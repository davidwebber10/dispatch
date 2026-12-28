// packages/core/src/limits/gauge.ts
// The usage gauge (#127): one account-wide summary of every provider's limit figures and every
// thread paused on a limit, for the header chip and the paused banner. Owns the throttled
// `usage-limits` broadcast, the one-push-per-window threshold alert, and the Codex refresh tick.
// No overseer imports: a future coordinator spawn guard calls nearLimit() and activePauses().
import type Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import * as appState from '../db/app-state.js';
import * as parksDb from '../db/usage-limits.js';
import * as terminalsDb from '../db/terminals.js';
import * as gaugeSettings from './gauge-settings.js';
import { CHAT_ID } from './service.js';
import type { LimitSnapshots, LimitWindows, ProviderExtras } from './snapshot.js';
import type { LimitKind } from './detect.js';

export const PROVIDERS = ['claude-code', 'codex'] as const;
/** Windows that count toward the warning. Not `overage` (usage credit). Codex has the first two. */
export const COUNTED = new Set(['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_fable']);
// `seven_day_overage_included` comes from the CLI stream and is not a model window (2026-11-06: it
// used to be labelled Fable, but it sat at 11% beside claude.ai's 18% Fable here, and at 8% beside a
// 35% weekly elsewhere). It is not counted and the web hides it. The real Fable window is
// `seven_day_fable`, from the usage read (claude-usage.ts).
const WINDOW_NAME: Record<string, string> = {
  five_hour: 'Session (5h)', seven_day: 'Weekly', seven_day_opus: 'Opus weekly', seven_day_sonnet: 'Sonnet weekly', seven_day_fable: 'Fable weekly', seven_day_overage_included: 'Weekly incl. extra',
};
import { forecast, type Forecast } from './forecast.js';
import type { ResetCredits } from './codex-poll.js';
import { nextReadAfter, type UsageReadResult } from './claude-usage.js';

const PROVIDER_NAME: Record<string, string> = { 'claude-code': 'Claude', codex: 'Codex', grok: 'Grok', antigravity: 'Antigravity' };
const WEEKLY_KINDS = new Set(['weekly', 'fable', 'opus', 'sonnet']);
/** The usage window each limit kind is about. `usage` (a limit the CLI did not name) has none: any counted window then counts. */
const LIMITED_WINDOW: Partial<Record<LimitKind, string>> = {
  session: 'five_hour', weekly: 'seven_day', opus: 'seven_day_opus', sonnet: 'seven_day_sonnet', fable: 'seven_day_fable',
};
const ALERTS_KEY = 'usage_limit_alerts';
/** A thread's Dispatch account from its config JSON; `cli` when it names none. */
export function accountIdOf(config: string | null | undefined): string {
  try { const c = JSON.parse(config || '{}'); return typeof c?.accountId === 'string' && c.accountId ? c.accountId : 'cli'; } catch { return 'cli'; }
}
const MIN = 60_000;
/** While an added Claude account's usage read waits (see nextReadAfter), its tiny turn runs at most this often. */
const CLAUDE_READ_BACKOFF_MS = 30 * MIN;
/** A read that the owner asks for (Refresh, "Check again") comes at most once in this time for one account. */
const CLAUDE_FORCED_MIN_MS = 30_000;
/**
 * What an account's sign-in can do for the usage figures (W1-H, 2026-11-09):
 * `sign-in-needed` (401, or a 403 that says expired or revoked: a new sign-in repairs it),
 * `not-available` (403 for scope: the sign-in runs threads but may not read usage; the tiny turn
 * gives the figures), `rate-limited` (429: the last figures stay), `ok`.
 */
export type UsageAccessState = 'ok' | 'sign-in-needed' | 'not-available' | 'rate-limited';
export interface UsageAccess { state: UsageAccessState; /** When the usage read last worked (ms), or null. */ lastOkAt: number | null }
const DEFAULTS = {
  /** At most one broadcast per this gap (trailing edge). A pause or settings change skips the wait. */
  throttleMs: 5000,
  tickMs: 60_000,
  /** Refresh Codex figures from a thread active this recently, or one still working. */
  codexActiveMs: 10 * MIN,
  /** At most this many Codex threads per tick. Each read is throttled per thread by its owner. */
  codexRefreshMax: 4,
  /** Two reset times this close are the same limit window (the CLI's reset time jitters by seconds). */
  sameWindowMs: 10 * MIN,
  /** With no active Codex thread, ask Codex directly at most this often. */
  codexPollMs: 5 * MIN,
  /** A provider poll (`polls`, Antigravity) reads each account at most this often, while a thread of its harness is active. */
  pollMs: 5 * MIN,
  /** Claude figures older than this get a background probe (a Pretty thread's turns keep them fresher). */
  claudeStaleMs: 5 * MIN,
  /** The usage read (claude-usage.ts) is one cheap request: run it this often while something is active. */
  claudeUsageMs: 2 * MIN,
  /** ...but only while something was active this recently: an idle machine is not probed. */
  claudeIdleMs: 30 * MIN,
  /** A null reset time keeps its alert key this long. */
  nullResetTtlMs: 7 * 24 * 60 * MIN,
};

export interface SummaryWindow { usedPercent: number | null; resetsAt: number | null; forecast?: Forecast | null }
/** One account of one tool in the summary. `accountId` is `cli` for the CLI's own login; `label` names the account for the sheet and the rings. */
/**
 * `isDefault` (owner decision N42 B, plan 2026-12-21, 3.3): the tool's default account, the one a new thread uses. The
 * chip follows it. The default always has an entry when the tool has another one, with empty `windows` when the
 * default has no figures yet, so the chip does not fall back to another account's figures.
 */
export interface SummaryProvider extends ProviderExtras { provider: string; accountId: string; label: string; plan?: string; asOf: number; windows: Record<string, SummaryWindow>; resetCredits?: ResetCredits; isDefault?: boolean }
/** An account the gauge tracks (multi-account spec 2026-11-06). `stockLabel`: the CLI login still has its stock name (the owner did not name it). `isDefault`: the tool's default account. */
export interface AccountRef { provider: string; accountId: string; label: string; stockLabel?: boolean; isDefault?: boolean }
export interface PausedGroup {
  provider: string;
  /**
   * The account the paused threads ran on (plan 2026-12-21, 2.7). Null: no account (a company-model thread, or a row
   * whose account is not known). Such a group reddens no account's ring.
   */
  accountId: string | null;
  /** The account's name ("Personal Ultra", or the plan for the CLI login under N44). Null with no account. */
  label: string | null;
  kind: string;
  earliestResetsAt: number | null;
  /** Paused and capped rows together. Chat's own park counts as one. */
  threads: number;
  capped: number;
  /** Chat's own turn is among the paused. */
  chat: boolean;
  /** The first paused thread for the banner's click (CHAT_ID when Chat is the only one). */
  firstTerminalId: string;
  firstSessionId: string | null;
  /** The earliest parked_at. */
  episodeStartedAt: number;
  /** The newest parked_at: a pause newer than a device's dismiss shows the banner again. */
  latestStartedAt: number;
  /**
   * When the limit stops holding the group back, so the chip is no longer red: the latest reset
   * over its rows. A row with no readable reset has no end time: the limit holds until the thread
   * resumes (the row goes away) or fresh figures for the provider, taken after the pause, show every
   * counted window under 100% (then the end is when those figures were taken). Null while any row is
   * still in that state, and the chip stays red. A failed wake stamps its row (a send failure is not
   * the limit). The retry timing (30 minutes, 6 hours) does not change this. The banner still lists it.
   */
  activeUntil: number | null;
}
export interface UsageSummary {
  type: 'usage-limits';
  /** When the daemon built this summary (ms). Informational: clients order by (epoch, rev), not by this clock. */
  at: number;
  /**
   * A random id made once per daemon start. A client orders summaries by (epoch, rev): a new
   * epoch always lands and resets its floor, so a restart whose clock went back is never ignored.
   */
  epoch: string;
  /**
   * Rises on every summary of this epoch, the GET answer and the broadcast alike. A client keeps
   * the highest it has seen in the epoch, so an older answer that lands late never wins.
   */
  rev: number;
  warnPercent: number;
  /** The daemon-wide push switch, so every open Settings follows a change made on another device. */
  pushOnWarn: boolean;
  providers: SummaryProvider[];
  paused: PausedGroup[];
}

export interface PushTarget { notifyAccount(input: { title: string; body: string; tag: string }): Promise<void> }

export interface GaugeDeps {
  db: Database.Database;
  snapshots: LimitSnapshots;
  broadcast: (event: Record<string, unknown>) => void;
  push?: PushTarget | null;
  accountFor: (provider: string, accountId?: string) => string;
  /** Every account of every tool, `cli` first per tool. Default: one `cli` account per tool. */
  accounts?: () => AccountRef[];
  /** Codex writes its limits into the session file: read the newest for one thread (throttled by its owner). */
  refreshCodex?: (terminalId: string, externalId: string | null, accountId?: string) => boolean;
  /**
   * Readers by terminal type for a provider whose figures come only from a read (Antigravity: agy-poll.ts).
   * The tick reads each account of the provider at most every `pollMs` while a thread of that type is
   * active, and an account with no figure once with nothing active. True when figures were recorded.
   */
  polls?: Record<string, (accountId: string) => Promise<boolean>>;
  /** Ask Codex itself for one account's limits (codex-poll.ts): used when no thread of that account gave a newer figure. */
  pollCodex?: (accountId?: string) => Promise<boolean>;
  /** Codex's banked limit resets, from the last direct read. */
  codexCredits?: (accountId?: string) => ResetCredits | null;
  /** Claude's limit resets (the Fable launch resets), from the last usage read (claude-usage.ts). */
  claudeCredits?: (accountId?: string) => ResetCredits | null;
  /** Run one tiny Claude turn to read the account's windows (claude-probe.ts), for when no Pretty thread reports. */
  probeClaude?: (accountId?: string) => Promise<boolean>;
  /** Read one Claude account's usage from Anthropic (claude-usage.ts): every window, Fable included, and the extra-usage spend. Preferred over the probe. */
  readClaudeUsage?: (accountId?: string) => Promise<UsageReadResult | boolean>;
  /** A short stamp of one account's token, never the token (null: not known, as for `cli`). A change ends a 401 or 403 wait at once. */
  claudeTokenStamp?: (accountId: string) => string | null;
  now?: () => number;
  /** The zone the push shows the reset time in. Default: this machine. */
  zone?: string;
  options?: Partial<typeof DEFAULTS>;
}

/** A window that still holds a figure: past its reset it shows `–` and never counts. */
/** "business" -> "Business" (Codex names its plan in lower case); "Ultra" and "Max_20x" stay as they are. */
const titleCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

const live = (w: SummaryWindow, now: number): boolean => w.usedPercent !== null && (w.resetsAt === null || w.resetsAt > now);

export class UsageGauge {
  private readonly o: typeof DEFAULTS;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private pending: NodeJS.Timeout | null = null;
  private lastSent = '';
  /** The soonest `runsOutAt` still ahead when last sent, or null. Once the clock passes it, send again (see send). */
  private resendAt: number | null = null;
  private rev = 0;
  private readonly epoch = randomUUID();
  /** When the tick last asked to refresh each Codex thread, for the least-recently-polled rotation. */
  private readonly polledAt = new Map<string, number>();

  constructor(private readonly d: GaugeDeps) {
    this.o = { ...DEFAULTS, ...d.options };
    this.now = d.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.tick(); } catch (err) { console.warn('[usage-gauge] tick failed:', err); } }, this.o.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
    this.timer = null;
    this.pending = null;
  }

  settings(): gaugeSettings.UsageLimitSettings { return gaugeSettings.get(this.d.db); }

  /** The current account's windows for one provider, percents rounded to integers. Null with no snapshot. */
  /** Every account the gauge tracks; without an accounts source, the CLI login of each tool. */
  private accountRefs(): AccountRef[] {
    return this.d.accounts?.() ?? PROVIDERS.map((p) => ({ provider: p, accountId: 'cli', label: PROVIDER_NAME[p] ?? p }));
  }

  private providerSummary(provider: string, accountId = 'cli', label?: string): (SummaryProvider & { account: string; figureAt: Record<string, number>; raw: Record<string, number | null> }) | null {
    const s = this.d.snapshots.get(provider, this.d.accountFor(provider, accountId), accountId);
    if (!s) return null;
    const windows: Record<string, SummaryWindow> = {};
    const raw: Record<string, number | null> = {}; // the unrounded figures: 99.6 shows as 100 but is not at the limit
    const history = this.d.snapshots.history(provider, s.account, accountId);
    const now = this.now();
    for (const [type, w] of Object.entries(s.windows as LimitWindows)) {
      raw[type] = w.usedPercent;
      const f = forecast(history[type], w, now);
      windows[type] = { usedPercent: w.usedPercent === null ? null : Math.round(w.usedPercent), resetsAt: w.resetsAt, ...(f ? { forecast: f } : {}) };
    }
    const credits = provider === 'codex' ? this.d.codexCredits?.(accountId) ?? null
      : provider === 'claude-code' ? this.d.claudeCredits?.(accountId) ?? null : null;
    return {
      provider, accountId, label: label ?? PROVIDER_NAME[provider] ?? provider, account: s.account, plan: s.plan, asOf: s.asOf, windows, figureAt: s.figureAt ?? {}, raw,
      ...(credits && credits.available > 0 ? { resetCredits: credits } : {}),
      ...(s.spend ? { spend: s.spend } : {}),
      ...(s.creditBalance ? { creditBalance: s.creditBalance } : {}),
      // Each model group (Antigravity), its percent rounded as the windows are.
      ...(s.groups?.length ? { groups: s.groups.map((g) => ({ ...g, usedPercent: Math.round(g.usedPercent) })) } : {}),
    };
  }

  /**
   * The park rows in `parked` or `capped`, without those of an archived thread (it can never resume, so it is not
   * paused) and without resuming rows (moved to another account, waiting for the first wake there: plan 2026-12-21, 2.8.1).
   */
  private pausedRows(): parksDb.ParkRow[] {
    return parksDb.listPaused(this.d.db).filter((r) => !(r.state === 'parked' && r.moved_at !== null)
      && (r.terminal_id === CHAT_ID || !terminalsDb.getById(this.d.db, r.terminal_id)?.archived_at));
  }

  /**
   * When one paused row's limit ends: its read reset, else when fresh figures showed the window clear,
   * else null (unknown, still holding). Fresh means taken after the limit was last detected for the
   * row (a resume that hits it again renews that), and clear means at least one live counted window
   * with a real figure and none of them at 100%. No figure, a null percentage, or only windows past
   * their reset is unknown, never clear.
   */
  private rowEnd(r: parksDb.ParkRow): number | null {
    if (r.resets_at !== null) return r.resets_at;
    // Seen to clear under this detection: it stays clear (the clearing reading expiring or a restart changes nothing) until a new detection.
    if (r.cleared_at !== null && r.cleared_at > r.detected_at) return r.cleared_at;
    // No account, no figures: the end is unknown. Never read the CLI login's figures for it (plan 2026-12-21, 2.7 step 7).
    if (r.account_id === null) return null;
    const end = this.freshClearEnd(r, r.account_id);
    if (end !== null) {
      try { parksDb.markCleared(this.d.db, r.terminal_id, r.detected_at, end); } catch (err) { console.warn('[usage-gauge] could not keep the cleared mark:', err); }
    }
    return end;
  }

  /** The time of the reading of the row's own account that shows its limit clear, or null. */
  private freshClearEnd(r: parksDb.ParkRow, accountId: string): number | null {
    const s = this.providerSummary(r.provider, accountId);
    if (!s) return null;
    const now = this.now();
    // The window the limit was about: only a reading of that window can clear it (another window under 100% says nothing).
    // A limit the CLI did not name (kind usage) has no window, so any counted window counts, as before.
    const named = LIMITED_WINDOW[r.kind];
    const figures = Object.entries(s.windows).filter(([type, w]) => (named ? type === named : COUNTED.has(type)) && live(w, now));
    // Any such live window at the limit holds it, old reading or not. Compared unrounded.
    if (figures.some(([type]) => (s.raw[type] ?? 0) >= 100)) return null;
    // A weekly limit may really have been a per-model one ("Opus weekly limit" reads as weekly): any weekly window at the limit holds it too.
    if (r.kind === 'weekly' && Object.entries(s.windows).some(([type, w]) => type.startsWith('seven_day') && COUNTED.has(type) && live(w, now) && (s.raw[type] ?? 0) >= 100)) return null;
    // A new reading is a window whose own figure was read after the detection: a kept or carried-forward old figure is not one.
    const times = figures.map(([type]) => s.figureAt[type] ?? s.asOf).filter((at) => at > r.detected_at);
    return times.length ? Math.max(...times) : null;
  }

  /**
   * Paused threads grouped by provider and account (plan 2026-12-21, 2.7 step 5), from the park rows in `parked` or
   * `capped`. A row with no account has its own group (key `provider|`), never folded into the CLI login. A resuming
   * row (moved to another account, waiting for its first wake there) is not paused and is left out (2.8.1).
   */
  private pausedGroups(): PausedGroup[] {
    const by = new Map<string, parksDb.ParkRow[]>();
    for (const r of this.pausedRows()) {
      const key = `${r.provider}|${r.account_id ?? ''}`;
      by.set(key, [...(by.get(key) ?? []), r]);
    }
    const refs = this.accountRefs();
    const out: PausedGroup[] = [];
    for (const rows of by.values()) {
      const { provider, account_id: accountId } = rows[0];
      // Mixed kinds: weekly beats session, then the latest pause wins.
      const latest = [...rows].sort((a, b) => b.parked_at - a.parked_at);
      const kind = (latest.find((r) => WEEKLY_KINDS.has(r.kind)) ?? latest[0]).kind;
      const resets = rows.filter((r) => r.state === 'parked' && r.resets_at !== null).map((r) => r.resets_at as number);
      const ends = rows.map((r) => this.rowEnd(r));
      const first = rows.find((r) => r.terminal_id !== CHAT_ID) ?? rows[0];
      const firstSessionId = first.terminal_id === CHAT_ID ? null : terminalsDb.getById(this.d.db, first.terminal_id)?.session_id ?? null;
      out.push({
        provider, accountId, label: accountId === null ? null : this.labelOf(refs, provider, accountId), kind,
        earliestResetsAt: resets.length ? Math.min(...resets) : null,
        threads: rows.length,
        capped: rows.filter((r) => r.state === 'capped').length,
        chat: rows.some((r) => r.terminal_id === CHAT_ID),
        firstTerminalId: first.terminal_id,
        firstSessionId,
        episodeStartedAt: Math.min(...rows.map((r) => r.parked_at)),
        latestStartedAt: Math.max(...rows.map((r) => r.parked_at)),
        activeUntil: ends.includes(null) ? null : Math.max(...(ends as number[])),
      });
    }
    return out;
  }

  /**
   * The name of an account in the summary and the pushes. Owner decision N44: when a tool has more than one
   * account, the CLI login that still has its stock name ("CLI login (this computer)") is named by its plan
   * ("Team" beside "Personal Ultra"). A name the owner gave is kept, and one account keeps its name.
   */
  private nameOf(a: AccountRef, refs: AccountRef[], plan: string | undefined): string {
    return a.stockLabel && plan && refs.filter((x) => x.provider === a.provider).length > 1 ? titleCase(plan) : a.label;
  }

  /** The summary name of one account ("Personal Ultra", "Team" for the CLI login under N44), or null when it is not listed. */
  accountName(provider: string, accountId: string): string | null {
    const refs = this.accountRefs();
    return refs.some((a) => a.provider === provider && a.accountId === accountId) ? this.labelOf(refs, provider, accountId) : null;
  }

  /** The summary name of one account, as `summary()` gives it (N44 included). */
  private labelOf(refs: AccountRef[], provider: string, accountId: string): string {
    const ref = refs.find((a) => a.provider === provider && a.accountId === accountId);
    if (!ref) return accountId;
    const plan = ref.stockLabel ? this.d.snapshots.get(provider, this.d.accountFor(provider, accountId), accountId)?.plan : undefined;
    return this.nameOf(ref, refs, plan);
  }

  summary(): UsageSummary {
    const providers: SummaryProvider[] = [];
    const refs = this.accountRefs();
    const paused = this.pausedGroups();
    const empty: { at: number; a: AccountRef }[] = [];
    for (const a of refs) {
      const s = this.providerSummary(a.provider, a.accountId, a.label);
      const flag = a.isDefault ? { isDefault: true } : {};
      if (s) { const { account: _account, figureAt: _figureAt, raw: _raw, ...rest } = s; providers.push({ ...rest, label: this.nameOf(a, refs, s.plan), ...flag }); }
      else if (a.isDefault) empty.push({ at: providers.length, a });
    }
    // The default account with no figures yet (plan 2026-12-21, 3.3): an entry with no windows, so the chip follows it
    // (a neutral dash) and never falls back to another account of the tool, red with an old pause. Only beside another
    // entry or a pause of the tool: a tool nobody uses gets no empty entry.
    for (const { at, a } of empty.reverse()) {
      if (!providers.some((p) => p.provider === a.provider) && !paused.some((g) => g.provider === a.provider)) continue;
      providers.splice(at, 0, { provider: a.provider, accountId: a.accountId, label: this.nameOf(a, refs, undefined), asOf: 0, windows: {}, isDefault: true });
    }
    const settings = this.settings();
    const at = this.now();
    this.rev = Math.max(at, this.rev + 1);
    return { type: 'usage-limits', at, epoch: this.epoch, rev: this.rev, warnPercent: settings.warnPercent, pushOnWarn: settings.pushOnWarn, providers, paused };
  }

  /** The tool's default account (the one a new thread uses), else the CLI login. */
  defaultAccount(provider: string): string {
    return this.accountRefs().find((a) => a.provider === provider && a.isDefault)?.accountId ?? 'cli';
  }

  /**
   * The highest counted window of one account at or above the threshold, or null. For a future spawn guard (ledger
   * N8): a caller that means "the account a new thread would use" passes `defaultAccount(provider)`.
   */
  nearLimit(provider: string, accountId: string = this.defaultAccount(provider)): { windowType: string; usedPercent: number; resetsAt: number | null } | null {
    const s = this.providerSummary(provider, accountId);
    if (!s) return null;
    const warn = this.settings().warnPercent;
    const now = this.now();
    let best: { windowType: string; usedPercent: number; resetsAt: number | null } | null = null;
    for (const [type, w] of Object.entries(s.windows)) {
      if (!COUNTED.has(type) || !live(w, now) || w.usedPercent! < warn) continue;
      if (!best || w.usedPercent! > best.usedPercent) best = { windowType: type, usedPercent: w.usedPercent!, resetsAt: w.resetsAt };
    }
    return best;
  }

  /**
   * The provider's threads stopped on a limit right now (parked or capped), of one account when `accountId` is given
   * (null: the rows with no account). A resuming row is not stopped (2.8.1). For a future spawn guard (ledger N8).
   */
  activePauses(provider: string, accountId?: string | null): parksDb.ParkRow[] {
    return this.pausedRows().filter((r) => r.provider === provider && (accountId === undefined || r.account_id === accountId));
  }

  // --- the one-push-per-window alert -------------------------------------------------------

  private alertKey(provider: string, account: string, type: string, resetsAt: number | null): string {
    return `${provider}|${account}|${type}|${resetsAt === null ? 'none' : resetsAt}`;
  }

  /** The stored key of the same limit window, or null. The reset time jitters between events, so any stored reset within `sameWindowMs` counts as the same window. */
  private alertedKey(alerts: Record<string, number>, provider: string, account: string, type: string, resetsAt: number | null): string | null {
    const prefix = `${provider}|${account}|${type}|`;
    for (const k of Object.keys(alerts)) {
      if (!k.startsWith(prefix)) continue;
      const r = k.slice(prefix.length);
      if (resetsAt === null ? r === 'none' : r !== 'none' && Math.abs(Number(r) - resetsAt) <= this.o.sameWindowMs) return k;
    }
    return null;
  }

  private loadAlerts(): Record<string, number> {
    try {
      const v = JSON.parse(appState.get(this.d.db, ALERTS_KEY) ?? '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }

  private saveAlerts(alerts: Record<string, number>, now: number): void {
    for (const [k, exp] of Object.entries(alerts)) if (typeof exp !== 'number' || exp < now) delete alerts[k];
    try { appState.set(this.d.db, ALERTS_KEY, JSON.stringify(alerts)); } catch (err) { console.warn('[usage-gauge] could not save alert keys:', err); }
  }

  /** Windows of `provider` at or above the threshold that have not alerted yet in their window. Marks them alerted. */
  private crossings(provider: string, accountId = 'cli'): { type: string; w: SummaryWindow }[] {
    const s = this.providerSummary(provider, accountId);
    if (!s) return [];
    const warn = this.settings().warnPercent;
    const now = this.now();
    const alerts = this.loadAlerts();
    const out: { type: string; w: SummaryWindow }[] = [];
    for (const [type, w] of Object.entries(s.windows)) {
      if (!COUNTED.has(type) || !live(w, now) || w.usedPercent! < warn) continue;
      if (this.alertedKey(alerts, provider, s.account, type, w.resetsAt)) continue;
      const key = this.alertKey(provider, s.account, type, w.resetsAt);
      alerts[key] = w.resetsAt ?? now + this.o.nullResetTtlMs;
      out.push({ type, w });
    }
    if (out.length) this.saveAlerts(alerts, now);
    return out;
  }

  private clock(ms: number): string {
    const now = this.now();
    let zone: string | undefined = this.d.zone;
    try { if (zone) new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { zone = undefined; }
    const time = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
    if (ms - now < 24 * 60 * MIN - MIN) return time;
    return `${new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short' }).format(new Date(ms))} ${time}`;
  }

  private sendPushes(provider: string, list: { type: string; w: SummaryWindow }[], accountId = 'cli'): void {
    if (!list.length || !this.settings().pushOnWarn || !this.d.push) return;
    const refs = this.accountRefs();
    const ref = refs.find((a) => a.provider === provider && a.accountId === accountId);
    const plan = ref?.stockLabel ? this.d.snapshots.get(provider, this.d.accountFor(provider, accountId), accountId)?.plan : undefined;
    const label = ref ? this.nameOf(ref, refs, plan) : undefined;
    // The CLI login is named only when N44 named it by its plan; with its stock name it is the tool alone.
    const who = (accountId === 'cli' && label === ref?.label) || !label ? (PROVIDER_NAME[provider] ?? provider) : `${PROVIDER_NAME[provider] ?? provider} (${label})`;
    for (const { type, w } of list) {
      // Template only: no model content ever goes into a push.
      const title = `${who} usage at ${w.usedPercent}%`;
      const body = `${WINDOW_NAME[type] ?? type} window${w.resetsAt === null ? '' : `, resets ${this.clock(w.resetsAt)}`}.`;
      this.d.push.notifyAccount({ title, body, tag: accountId === 'cli' ? `usage-${provider}-${type}` : `usage-${provider}-${accountId}-${type}` }).catch((err) => console.warn('[usage-gauge] push failed:', err));
    }
  }

  // --- inputs -------------------------------------------------------------------------------

  /** An account's snapshot changed: alert on a new crossing, then broadcast (throttled). */
  onRecord(provider: string, accountId = 'cli'): void {
    this.sendPushes(provider, this.crossings(provider, accountId), accountId);
    this.schedule();
  }

  /** A pause started or ended: broadcast at once. */
  pausesChanged(): void { this.flush(); }

  /**
   * The settings changed. Never pushes by itself: every window already at or above the new level
   * is marked alerted for its current window. Then broadcast at once, so every client recolors.
   */
  settingsChanged(): void {
    for (const a of this.accountRefs()) this.crossings(a.provider, a.accountId);
    this.flush();
  }

  /** The accounts changed (one added or removed): broadcast at once. */
  /** An account added or removed: broadcast, and read a new account at once (it has no figures yet). */
  accountsChanged(): void {
    this.flush();
    try { this.maybeProbeClaude(); } catch (err) { console.warn('[usage-gauge] account read failed:', err); }
    try { this.maybePoll(); } catch (err) { console.warn('[usage-gauge] account poll failed:', err); }
  }

  private lastCodexPoll = new Map<string, number>();
  private codexPolling = new Set<string>();
  private lastClaudeProbe = new Map<string, number>();
  private lastClaudeRead = new Map<string, number>();
  /**
   * An account whose usage read failed: no read before `until` (nextReadAfter; the CLI login too).
   * `auth`: a 401 or 403, which a changed token (`stamp`) ends at once. `probe`: the tiny turn still runs meanwhile.
   * `reason`: why the read failed. It is kept here and not read from the access state: an account that a 403 refused
   * keeps its `not-available` state through a later 429, and the wait of that 429 must hold all the same.
   */
  private claudeWait = new Map<string, { until: number; reason: Extract<UsageReadResult, { ok: false }>['reason']; auth: boolean; stamp: string | null; probe: boolean }>();
  /** Failed reads in a row, per account. A good read clears it. */
  private claudeFailures = new Map<string, number>();
  private claudeAccess = new Map<string, UsageAccess>();
  /** Accounts the owner asked to check again: read on the next pass, whatever the wait. */
  private claudeForced = new Set<string>();
  private claudeReading = new Set<string>();
  private claudeProbing = new Set<string>();

  /**
   * Keep Claude's figures current without a Pretty thread: when the last report is older than
   * claudeStaleMs and some thread was active within claudeIdleMs, run one probe (at most one per
   * claudeStaleMs). A Pretty thread in use keeps the figures fresh, so then it never runs.
   */
  private maybeProbeClaude(): void {
    const now = this.now();
    const since = new Date(now - this.o.claudeIdleMs).toISOString();
    const active = !!this.d.db.prepare('SELECT 1 FROM terminals WHERE archived_at IS NULL AND last_activity_at >= ? LIMIT 1').get(since);
    // The usage read is one request per account: run it on its own clock, whatever the stream
    // reports (a Pretty thread's events keep `asOf` fresh but carry no Fable window and no spend).
    // An account with no figures yet (just added) is read at once, active or not, so it shows without use.
    if (this.d.readClaudeUsage) {
      for (const a of this.accountRefs()) {
        if (a.provider !== 'claude-code' || this.claudeReading.has(a.accountId)) continue;
        const id = a.accountId;
        const hasFigures = !!this.d.snapshots.get('claude-code', this.d.accountFor('claude-code', id), id);
        let forced = this.claudeForced.has(id);
        if (forced) {
          const hold = this.holdAskedRead(id, now);
          if (hold === 'soon') continue; // it stays asked: a later pass reads it
          this.claudeForced.delete(id);
          if (hold === 'wait') forced = false; // the wait of a 429 holds: the usual rules below decide
        }
        const stamp = this.d.claudeTokenStamp?.(id) ?? null;
        const wait = this.claudeWait.get(id);
        if (wait && !forced) {
          if (wait.auth && stamp !== null && stamp !== wait.stamp) {
            // The account was signed in again (its token changed): read it at once, with a fresh count.
            this.claudeWait.delete(id); this.claudeFailures.delete(id); this.lastClaudeRead.delete(id);
          } else if (now < wait.until) {
            // No read inside the wait. The tiny turn keeps the figures: the CLI login at its usual pace, an added account every 30 minutes.
            if (wait.probe && (active || !hasFigures)) this.fallbackProbe(now, id, id === 'cli' ? this.o.claudeStaleMs : Math.max(this.o.claudeStaleMs, CLAUDE_READ_BACKOFF_MS));
            continue;
          }
        }
        if (!forced) {
          if (!active && hasFigures) continue;
          if (now - (this.lastClaudeRead.get(id) ?? -Infinity) < this.o.claudeUsageMs) continue;
        }
        this.lastClaudeRead.set(id, now);
        this.claudeReading.add(id);
        void this.d.readClaudeUsage(id).catch(() => false)
          .then((r) => this.claudeReadDone(id, r, now, stamp))
          .finally(() => { this.claudeReading.delete(id); });
      }
      return;
    }
    if (active) this.fallbackProbe(now, 'cli');
  }

  /** One usage read ended: keep what the sign-in can do, and on a failure set the wait by its reason (nextReadAfter). */
  private claudeReadDone(id: string, r: UsageReadResult | boolean, now: number, stamp: string | null): void {
    // A reader that answers true or false (before W1-H): false is a failure with no reason, and claims no state.
    const known = typeof r !== 'boolean';
    const res: UsageReadResult = known ? r : r ? { ok: true } : { ok: false, reason: 'network' };
    const prev = this.claudeAccess.get(id);
    if (res.ok) {
      this.claudeWait.delete(id);
      this.claudeFailures.delete(id);
      if (known) this.claudeAccess.set(id, { state: 'ok', lastOkAt: this.now() });
      return;
    }
    const failures = (this.claudeFailures.get(id) ?? 0) + 1;
    this.claudeFailures.set(id, failures);
    // A refused sign-in stays said through a later 429 or network failure: only a good read or a 401/403 changes it.
    const refused = prev?.state === 'sign-in-needed' || prev?.state === 'not-available';
    const state: UsageAccessState | null = !known ? null
      : res.reason === 'unauthorized' ? 'sign-in-needed'
      : res.reason === 'forbidden' ? (res.detail === 'expired' ? 'sign-in-needed' : 'not-available')
      : res.reason === 'rate-limited' && !refused ? 'rate-limited'
      : null;
    if (state) this.claudeAccess.set(id, { state, lastOkAt: prev?.lastOkAt ?? null });
    const current = this.claudeAccess.get(id)?.state;
    // A refused token cannot run a turn either, so an added account takes none. The CLI login does: the turn makes the CLI renew its token.
    const probe = !(current === 'sign-in-needed' && id !== 'cli');
    this.claudeWait.set(id, { until: nextReadAfter(res, failures, now), reason: res.reason, auth: res.reason === 'unauthorized' || res.reason === 'forbidden', stamp, probe });
    if (probe) this.fallbackProbe(now, id);
  }

  /** What one Claude account's sign-in can do for the usage figures, or null when no read has said yet. Never the token. */
  claudeUsageAccess(accountId = 'cli'): UsageAccess | null {
    const a = this.claudeAccess.get(accountId);
    return a ? { ...a } : null;
  }

  /**
   * Why a read that the owner asked for does not run now (v4.5.0 review, I6), or null when it may run.
   * `wait`: Anthropic answered 429 and its wait still runs, whatever the access state of the account says.
   * `soon`: the last read of this account was less than CLAUDE_FORCED_MIN_MS ago (many presses give one read).
   */
  private holdAskedRead(id: string, now: number): 'wait' | 'soon' | null {
    const wait = this.claudeWait.get(id);
    if (wait?.reason === 'rate-limited' && now < wait.until) return 'wait';
    if (now - (this.lastClaudeRead.get(id) ?? -Infinity) < CLAUDE_FORCED_MIN_MS) return 'soon';
    return null;
  }

  /**
   * The owner pressed "Check again": read this account now, inside the wait of a 401, 403 or failed read and with
   * nothing active. The wait of a 429 holds, and two such reads of one account are at least 30 seconds apart.
   */
  checkClaudeNow(accountId = 'cli'): void {
    this.claudeForced.add(accountId);
    try { this.maybeProbeClaude(); } catch (err) { console.warn('[usage-gauge] account read failed:', err); }
  }

  /**
   * The Refresh button of the usage window (2026-11-09): read every Claude account and ask every Codex
   * account now, whatever their normal clocks, then broadcast. It resolves when the reads end. A Claude
   * account that Anthropic asked to wait (429 with its wait still running) is not read: the wait holds,
   * whatever the access state says. An account that was read less than 30 seconds ago is not read again.
   * `only` (a terminal type, 2026-12-08): read only the accounts of that harness (the New Thread window).
   */
  async refreshNow(only?: string): Promise<void> {
    const now = this.now();
    const reads: Promise<unknown>[] = [];
    for (const a of this.accountRefs()) {
      if (only && a.provider !== only) continue;
      const id = a.accountId;
      if (a.provider === 'claude-code' && this.d.readClaudeUsage) {
        if (this.claudeReading.has(id)) continue;
        if (this.holdAskedRead(id, now)) continue;
        const stamp = this.d.claudeTokenStamp?.(id) ?? null;
        this.lastClaudeRead.set(id, now);
        this.claudeReading.add(id);
        reads.push(this.d.readClaudeUsage(id).catch(() => false)
          .then((r) => this.claudeReadDone(id, r, now, stamp))
          .finally(() => { this.claudeReading.delete(id); }));
      } else if (a.provider === 'codex' && this.d.pollCodex) {
        if (this.codexPolling.has(id)) continue;
        this.lastCodexPoll.set(id, now);
        this.codexPolling.add(id);
        reads.push(this.d.pollCodex(id).catch(() => false).finally(() => { this.codexPolling.delete(id); }));
      } else if (this.d.polls?.[a.provider]) {
        // The Refresh of every account skips a CLI login that Dispatch never used (security review 2, C3).
        if (!only && this.pollUnused(a.provider, id)) continue;
        const p = this.startPoll(a.provider, id, now);
        if (p) reads.push(p);
      }
    }
    await Promise.allSettled(reads);
    this.flush();
  }

  /** The tiny Claude turn as one account, only when its figures are stale: at most one per `minGapMs` (claudeStaleMs) per account. */
  private fallbackProbe(now: number, accountId = 'cli', minGapMs = this.o.claudeStaleMs): void {
    if (!this.d.probeClaude) return;
    if (now - (this.lastClaudeProbe.get(accountId) ?? -Infinity) < minGapMs) return;
    const s = this.d.snapshots.get('claude-code', this.d.accountFor('claude-code', accountId), accountId);
    if (s && now - s.asOf < this.o.claudeStaleMs) return;
    if (this.claudeProbing.has(accountId)) return;
    this.lastClaudeProbe.set(accountId, now);
    this.claudeProbing.add(accountId);
    const turn = this.d.probeClaude(accountId).catch(() => false);
    void turn.finally(() => { this.claudeProbing.delete(accountId); });
    // A turn that worked made the CLI renew its own token: a 401 wait on the CLI login ends here, not 6 hours later.
    void turn.then((ok) => {
      if (ok && accountId === 'cli' && this.claudeAccess.get('cli')?.state === 'sign-in-needed' && this.claudeWait.get('cli')?.auth) this.claudeWait.delete('cli');
    });
  }

  /**
   * 60 s: refresh Codex from its threads (one active in the last 10 minutes, or one still working:
   * a long turn writes no activity stamp); with none, ask Codex itself, at most every codexPollMs.
   * Then broadcast if the summary changed. The broadcast runs even when nothing was refreshed: an
   * account switch changes the summary with no new record.
   */
  tick(): void {
    try {
      this.maybeProbeClaude();
      // Threads first; every Codex account that got no newer figure from a thread (none active, or
      // their files hold nothing new, as after a restart that stamps activity) is asked directly.
      const recorded = this.refreshCodexThreads();
      this.maybePollCodex(recorded);
      this.maybePoll();
    } finally {
      this.schedule();
    }
  }

  /**
   * Read a bounded set of Codex threads, from every working one and any active lately. The least
   * recently polled go first, so a 5th working thread, or a live one behind rows stuck at
   * `working`, gets its turn within a few ticks. Ties go to working, then newest activity. Each
   * read records only a figure newer than the held one, so the newest report wins whatever the
   * order. True only when some read recorded a newer figure; false with no candidate thread, no
   * refresher, or reads that found nothing new: then Codex is asked directly.
   */
  private refreshCodexThreads(): Set<string> {
    const recorded = new Set<string>();
    const refresh = this.d.refreshCodex;
    if (!refresh) return recorded;
    const since = new Date(this.now() - this.o.codexActiveMs).toISOString();
    const rows = this.d.db.prepare(
      `SELECT id, external_id, config FROM terminals
       WHERE type = 'codex' AND archived_at IS NULL AND external_id IS NOT NULL
         AND (status = 'working' OR last_activity_at >= ?)
       ORDER BY (status = 'working') DESC, last_activity_at DESC`,
    ).all(since) as { id: string; external_id: string; config: string | null }[];
    // Forget threads that are no longer candidates, so the map stays as small as the set.
    const ids = new Set(rows.map((r) => r.id));
    for (const id of this.polledAt.keys()) if (!ids.has(id)) this.polledAt.delete(id);
    if (!rows.length) return recorded;
    // A stable sort keeps the SQL order among equal poll times.
    const picked = rows
      .map((row, i) => ({ row, i, at: this.polledAt.get(row.id) ?? 0 })) // 0: never polled, goes first
      .sort((a, b) => (a.at - b.at) || (a.i - b.i))
      .slice(0, this.o.codexRefreshMax);
    const now = this.now();
    for (const { row } of picked) {
      this.polledAt.set(row.id, now);
      const accountId = accountIdOf(row.config);
      try { if (refresh(row.id, row.external_id, accountId)) recorded.add(accountId); } catch (err) { console.warn('[usage-gauge] Codex refresh failed:', err); }
    }
    return recorded;
  }

  /** Every Codex account no thread refreshed: ask Codex itself (codex-poll.ts), at most every codexPollMs per account. */
  private maybePollCodex(recorded: Set<string>): void {
    if (!this.d.pollCodex) return;
    for (const a of this.accountRefs()) {
      if (a.provider !== 'codex' || recorded.has(a.accountId) || this.codexPolling.has(a.accountId)) continue;
      if (this.now() - (this.lastCodexPoll.get(a.accountId) ?? -Infinity) < this.o.codexPollMs) continue;
      this.lastCodexPoll.set(a.accountId, this.now());
      this.codexPolling.add(a.accountId);
      const id = a.accountId;
      void this.d.pollCodex(id).catch(() => false).finally(() => { this.codexPolling.delete(id); });
    }
  }

  /** When each provider poll last read an account, keyed `${provider}|${accountId}`. An entry also means the account had its first read. */
  private lastPoll = new Map<string, number>();
  private polling = new Set<string>();

  /**
   * The CLI login of a polled provider (Antigravity) that this Mac never ran a thread of (security review 2, C3):
   * every Mac lists it, also with the harness not installed, so a read of it at each start would start
   * `agy` for people who never used it. An added account, or a thread of the type (archived too), ends that.
   */
  private pollUnused(provider: string, accountId: string): boolean {
    if (accountId !== 'cli') return false;
    return !this.d.db.prepare('SELECT 1 FROM terminals WHERE type = ? LIMIT 1').get(provider);
  }

  /** Start one poll of an account, unless one runs. Never throws; the promise never rejects. */
  private startPoll(provider: string, accountId: string, now: number): Promise<unknown> | null {
    const read = this.d.polls?.[provider];
    const key = `${provider}|${accountId}`;
    if (!read || this.polling.has(key)) return null;
    this.lastPoll.set(key, now);
    this.polling.add(key);
    let p: Promise<unknown>;
    try { p = read(accountId); } catch { p = Promise.resolve(false); }
    return p.catch(() => false).finally(() => { this.polling.delete(key); });
  }

  /**
   * The provider polls (Antigravity, spec 2026-12-08): no timer of their own, they run in the tick. Each
   * account is read at most every `pollMs`, and only while a thread of the provider's type works or was
   * active within `claudeIdleMs`: an idle Mac, or one busy with other tools only, runs no such read. An
   * account with no figure yet (just added, or the first tick after a start) is read once, active or not.
   * The New Thread window asks for a read when it opens (refreshNow with a harness), which covers the rest.
   */
  private maybePoll(): void {
    const polls = this.d.polls;
    if (!polls) return;
    const now = this.now();
    const since = new Date(now - this.o.claudeIdleMs).toISOString();
    const activeOf = new Map<string, boolean>();
    for (const a of this.accountRefs()) {
      if (!polls[a.provider]) continue;
      const key = `${a.provider}|${a.accountId}`;
      if (this.polling.has(key)) continue;
      let active = activeOf.get(a.provider);
      if (active === undefined) {
        active = !!this.d.db.prepare(
          "SELECT 1 FROM terminals WHERE type = ? AND archived_at IS NULL AND (status = 'working' OR last_activity_at >= ?) LIMIT 1",
        ).get(a.provider, since);
        activeOf.set(a.provider, active);
      }
      const last = this.lastPoll.get(key);
      if (active) {
        if (last !== undefined && now - last < this.o.pollMs) continue;
      } else {
        // Nothing active: only the first read of an account with no figure.
        if (last !== undefined) continue;
        if (this.pollUnused(a.provider, a.accountId)) continue;
        if (this.d.snapshots.get(a.provider, this.d.accountFor(a.provider, a.accountId), a.accountId)) continue;
      }
      void this.startPoll(a.provider, a.accountId, now);
    }
  }

  // --- the throttled broadcast --------------------------------------------------------------

  private schedule(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => { this.pending = null; this.send(); }, this.o.throttleMs);
    this.pending.unref?.();
  }

  private flush(): void {
    if (this.pending) { clearTimeout(this.pending); this.pending = null; }
    this.send();
  }

  /**
   * Send only when the payload changed. Percents are already integers. `at`, `epoch` and `rev` are
   * left out: they move on every call. `asOf` moves on every turn, so it is compared at 5-minute
   * grain: enough for the client's 30-minute staleness dim. A forecast's `runsOutAt` is left out
   * too. It is projected from now, so it moves on every tick with no new figure, and far faster
   * than the clock on a slow pace: 2 points an hour with 78 left moves it 40 minutes a minute, so
   * no fixed grain holds it still. A real change still sends: a new figure moves `usedPercent` or
   * `asOf`, and the pace's basis or a flip of `lastsUntilReset` is in the key. Every send carries
   * the fresh `runsOutAt`.
   *
   * A client shows "used up" once a held `runsOutAt` is past. So once the clock passes the soonest
   * one sent, send again with no other change. With no new figure the projection only moves later,
   * and faster as the span grows. The next run-out is the span times (points left / points gained)
   * ahead, so a typical idle episode resends a few times, not every tick. Near saturation it can
   * resend every tick (once a minute) until that gap passes a minute: from 0 to 99.4% in an hour,
   * that is the first 105 idle minutes, and about 220 sends in six hours. A window already at 100%
   * is used up for real and never sets this.
   */
  private send(): void {
    let summary: UsageSummary;
    try { summary = this.summary(); } catch (err) { console.warn('[usage-gauge] summary failed:', err); return; }
    const { at: _at, epoch: _epoch, rev: _rev, ...stable } = summary;
    const grain = (t: number) => Math.floor(t / (5 * MIN));
    const window = (w: SummaryWindow) => {
      if (!w.forecast) return w;
      const { runsOutAt: _runsOutAt, ...forecast } = w.forecast;
      return { ...w, forecast };
    };
    const providers = summary.providers.map((p) => ({
      ...p,
      asOf: grain(p.asOf),
      windows: Object.fromEntries(Object.entries(p.windows).map(([k, w]) => [k, window(w)])),
    }));
    const key = JSON.stringify({ ...stable, providers });
    const now = summary.at;
    if (key === this.lastSent && (this.resendAt === null || now < this.resendAt)) return;
    this.lastSent = key;
    this.resendAt = null;
    for (const p of summary.providers) {
      for (const w of Object.values(p.windows)) {
        const f = w.forecast;
        if (!f || f.lastsUntilReset || f.runsOutAt === null || f.runsOutAt <= now || (w.usedPercent ?? 0) >= 100) continue;
        if (this.resendAt === null || f.runsOutAt < this.resendAt) this.resendAt = f.runsOutAt;
      }
    }
    this.d.broadcast(summary as unknown as Record<string, unknown>);
  }
}
