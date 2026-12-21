// packages/core/src/limits/claude-usage.ts
// Claude's usage straight from Anthropic (2026-11-06): the same figures claude.ai's usage page shows,
// per-model weekly windows (Fable, Opus, Sonnet) and extra-usage spend included. The Claude Code
// login is enough: `GET api.anthropic.com/api/oauth/usage` with the OAuth token the CLI holds, no
// turn needed. Before this the gauge ran a tiny Claude turn and read the stream's rate_limit_event,
// which names no per-model window, so "Fable" was really the weekly-with-extra figure.
//
// The token, in order: Dispatch's own saved login (the thread spawn env), the CLI's credentials
// file, then the macOS keychain item the CLI writes. The token is never refreshed here: a refresh
// would spend the CLI's refresh token; an expired token simply fails the read, and the old probe
// (claude-probe.ts) runs a turn, which makes the CLI refresh it for next time.
//
// A failed read says why (W1-H, 2026-11-09: UsageReadResult), so the gauge backs off by the reason
// (nextReadAfter) and the account card says what to do. A saved account's token comes from
// `claude setup-token`: it has the scope to run a model only, and both endpoints answer it 403
// `permission_error` ("OAuth token does not meet scope requirement any_of(user:profile, user:office)").
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import type { LimitSnapshots, LimitWindows, ProviderExtras } from './snapshot.js';
import type { ResetCredits, ResetCredit } from './codex-poll.js';

/**
 * Where the reads go. Always api.anthropic.com, except for a manual check against a stand-in on this
 * machine (W1-H): `DISPATCH_TEST_ANTHROPIC_BASE` is taken only when it is a plain loopback origin
 * (`http://127.0.0.1:<port>` or `http://localhost:<port>`), so no env value can send a token off the machine.
 */
export function anthropicBase(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.DISPATCH_TEST_ANTHROPIC_BASE ?? '';
  return /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(v) ? v : 'https://api.anthropic.com';
}
export const USAGE_URL = `${anthropicBase()}/api/oauth/usage`;
/**
 * The read Dispatch makes (2026-11-09): `cedar_ember=1` adds the limit-reset block (the Fable launch
 * resets) to the same answer, every window still in it. Anthropic offers the resets to Claude Code
 * only: any other User-Agent is answered `eligible: false, ineligible_reason: "surface"`.
 */
export const USAGE_READ_URL = `${USAGE_URL}?cedar_ember=1`;
export const PROFILE_URL = `${anthropicBase()}/api/oauth/profile`;
const USER_AGENT = 'claude-cli/2.1.321 (external, cli)';
const HEADERS = { 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01', Accept: 'application/json', 'User-Agent': USER_AGENT };
const TIMEOUT_MS = 15_000;
const PROFILE_TTL_MS = 60 * 60_000;

const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null);
const iso = (v: unknown): number | null => { if (typeof v !== 'string') return null; const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
/**
 * A reset time in ms: a number in seconds or in ms, or an ISO string. `/api/oauth/usage` sends ISO strings;
 * Claude Code's get_usage has sent epoch seconds as well (claude-get-usage.ts). Anything else: null.
 */
export const resetMs = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v) { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
};
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** The window key of one `limits[]` entry: `seven_day` for the all-models weekly, `seven_day_<model>` for a scoped one. */
export function limitKey(l: any): string | null {
  const kind = typeof l?.kind === 'string' ? l.kind : '';
  const model = l?.scope?.model;
  const name = typeof model?.display_name === 'string' && model.display_name ? model.display_name : typeof model?.id === 'string' && model.id ? model.id : '';
  if (kind === 'weekly_all') return 'seven_day';
  if (kind === 'weekly_scoped') return name ? `seven_day_${slug(name)}` : null;
  if (kind === 'five_hour' || kind === 'session') return 'five_hour';
  if (!kind) return null;
  return name ? `${kind}_${slug(name)}` : kind;
}

/**
 * Windows, spend and plan from an `/api/oauth/usage` body. Percents there are 0-100 already. The
 * legacy top-level fields (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, ...) come
 * first; `limits[]` then adds or overrides (newer accounts null the legacy per-model fields out).
 */
export function parseClaudeUsage(body: any): { windows: LimitWindows; extras: ProviderExtras } {
  const windows: LimitWindows = {};
  const extras: ProviderExtras = {};
  if (!body || typeof body !== 'object') return { windows, extras };
  for (const [key, w] of Object.entries(body)) {
    if (!w || typeof w !== 'object' || !/^(five_hour|seven_day(_[a-z_]+)?)$/.test(key)) continue;
    const used = pct((w as any).utilization);
    const resetsAt = resetMs((w as any).resets_at);
    if (used !== null || resetsAt !== null) windows[key] = { usedPercent: used, resetsAt };
  }
  if (Array.isArray(body.limits)) {
    for (const l of body.limits) {
      const key = limitKey(l);
      if (!key) continue;
      const used = pct(l.percent);
      const resetsAt = resetMs(l.resets_at);
      if (used !== null || resetsAt !== null) windows[key] = { usedPercent: used, resetsAt };
    }
  }
  const x = body.extra_usage;
  if (x && typeof x === 'object' && x.is_enabled !== false) {
    const used = Number(x.used_credits);
    const limit = Number(x.monthly_limit);
    if (Number.isFinite(used)) {
      extras.spend = { usedMinor: Math.round(used), limitMinor: Number.isFinite(limit) && limit > 0 ? Math.round(limit) : null, currency: typeof x.currency === 'string' ? x.currency : 'USD' };
      const u = pct(x.utilization);
      if (u !== null) windows.overage = { usedPercent: u, resetsAt: null };
    }
  }
  return { windows, extras };
}

// --- the token -------------------------------------------------------------------------------

interface Cred { token: string; expiresAt: number | null }

function fromCredentialsFile(home: string, env: NodeJS.ProcessEnv): Cred | null {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  for (const name of ['.credentials.json', 'credentials.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const o = j?.claudeAiOauth;
      if (typeof o?.accessToken === 'string' && o.accessToken) return { token: o.accessToken, expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : null };
    } catch { /* next */ }
  }
  return null;
}

let keychainCache: { at: number; cred: Cred | null } | null = null;
function fromKeychain(now: number): Promise<Cred | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  if (keychainCache && now - keychainCache.at < 60_000) return Promise.resolve(keychainCache.cred);
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 }, (err, stdout) => {
      let cred: Cred | null = null;
      if (!err) {
        try { const o = JSON.parse(String(stdout).trim())?.claudeAiOauth; if (typeof o?.accessToken === 'string' && o.accessToken) cred = { token: o.accessToken, expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : null }; } catch { /* not JSON */ }
      }
      keychainCache = { at: now, cred };
      resolve(cred);
    });
  });
}

export interface TokenSourceOpts {
  /** Dispatch's own saved login (ClaudeLoginService), when the owner signed in through the app. */
  saved?: () => string | null;
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  keychain?: (now: number) => Promise<Cred | null>;
}

/** The best current Claude OAuth token: the saved login, else the later-expiring of the CLI's file and keychain logins. */
export async function readClaudeToken(opts: TokenSourceOpts = {}): Promise<string | null> {
  const saved = opts.saved?.();
  if (saved) return saved;
  const now = (opts.now ?? Date.now)();
  const file = fromCredentialsFile(opts.home ?? os.homedir(), opts.env ?? process.env);
  const kc = await (opts.keychain ?? fromKeychain)(now);
  const live = [file, kc].filter((c): c is Cred => !!c && (c.expiresAt === null || c.expiresAt > now));
  live.sort((a, b) => (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity));
  return live[0]?.token ?? file?.token ?? kc?.token ?? null;
}

export const ORG_PLANS: Record<string, string> = { claude_team: 'Team', claude_enterprise: 'Enterprise', claude_max: 'Max', claude_pro: 'Pro' };

/**
 * The plan name of a `/api/oauth/profile` body: `organization.plan_display_name`, else the organization
 * type, else the person's own flags. A Team seat's profile has no `plan_display_name` (2026-12-01:
 * `organization_type: "claude_team"`, `seat_tier: "team_tier_1"`), so without the fallback the card kept
 * the name of the login before it. Undefined when the body names no plan.
 */
export function planOfProfile(body: any): string | undefined {
  const org = body?.organization ?? {};
  if (typeof org.plan_display_name === 'string' && org.plan_display_name) return org.plan_display_name;
  if (typeof org.organization_type === 'string' && ORG_PLANS[org.organization_type]) return ORG_PLANS[org.organization_type];
  const acct = body?.account ?? {};
  if (acct.has_claude_max === true) return 'Max';
  if (acct.has_claude_pro === true) return 'Pro';
  return undefined;
}

/** Who a Claude token belongs to (`/api/oauth/profile`): email, account id and plan name. Null when it cannot be asked. */
export async function fetchClaudeProfile(token: string, f: typeof fetch = fetch): Promise<{ email?: string; accountUuid?: string; plan?: string } | null> {
  const r = await getJson(f, PROFILE_URL, token);
  if (!r || r.status !== 200 || !r.body) return null;
  const acct = r.body.account ?? {};
  const plan = planOfProfile(r.body);
  return {
    ...(typeof acct.email === 'string' ? { email: acct.email } : {}),
    ...(typeof acct.uuid === 'string' ? { accountUuid: acct.uuid } : {}),
    ...(plan ? { plan } : {}),
  };
}

/**
 * The account's limit resets (`cedar_ember`, 2026-11-09): one entry per reset left on each grant that is
 * not paused, soonest expiry first. Null when the account is not eligible or has none left. Spending one
 * stays on claude.ai (Settings → Usage → Limit resets).
 */
export function parseClaudeResets(body: any): ResetCredits | null {
  const c = body?.cedar_ember;
  if (!c || c.eligible !== true || !Array.isArray(c.grants)) return null;
  const credits: ResetCredit[] = [];
  for (const g of c.grants) {
    if (!g || g.paused === true || typeof g.id !== 'string') continue;
    const left = Number(g.resets_left);
    if (!Number.isFinite(left) || left <= 0) continue;
    for (let i = 0; i < Math.min(left, 20); i++) credits.push({ id: i === 0 ? g.id : `${g.id}#${i + 1}`, expiresAt: iso(g.ends_at), title: typeof g.label === 'string' ? g.label : null });
  }
  if (!credits.length) return null;
  credits.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  return { available: credits.length, nextExpiresAt: credits[0].expiresAt, credits };
}

// --- the reader ------------------------------------------------------------------------------

export interface ClaudeUsageDeps {
  snapshots: LimitSnapshots;
  accountFor: (provider: string, accountId?: string) => string;
  /** The token of one Dispatch account (`cli`: the CLI's own login). */
  token: (accountId: string) => Promise<string | null>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

interface Answer { status: number; body: any; retryAfterMs?: number }
async function getJson(f: typeof fetch, url: string, token: string): Promise<Answer | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await f(url, { headers: { ...HEADERS, Authorization: `Bearer ${token}` }, signal: ctl.signal });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { body = null; }
    // Retry-After as a number of seconds (what the endpoint sends); a date form is not used here.
    const secs = Number(res.headers?.get?.('retry-after') ?? NaN);
    return { status: res.status, body, ...(Number.isFinite(secs) && secs > 0 ? { retryAfterMs: Math.round(secs * 1000) } : {}) };
  } catch { return null; } finally { clearTimeout(t); }
}

// --- why a read failed (W1-H, 2026-11-09) ------------------------------------------------------

/**
 * The result of one usage or profile read. `forbidden` carries `detail` when the body says why:
 * `scope` (the token may run a model but not read usage: every `claude setup-token` token, which
 * Anthropic answers `permission_error` / `oauth_scope_insufficient`), or `expired` (the token is
 * expired or revoked, so a new sign-in repairs it). Never holds the token.
 */
export type UsageReadFailure = {
  ok: false;
  reason: 'no-token' | 'unauthorized' | 'forbidden' | 'rate-limited' | 'server' | 'network';
  status?: number;
  retryAfterMs?: number;
  detail?: 'scope' | 'expired';
};
export type UsageReadResult = { ok: true } | UsageReadFailure;

const errorOf = (body: any): { type: string; message: string; code: string } => {
  const e = body?.error;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  return { type: str(e?.type), message: str(e?.message), code: str(e?.details?.error_code) };
};

/** The typed failure of an answer that is not a good 200 (null: no answer at all). */
export function failureOf(r: { status: number; body: any; retryAfterMs?: number } | null): UsageReadFailure {
  if (!r) return { ok: false, reason: 'network' };
  const { status } = r;
  if (status === 401) return { ok: false, reason: 'unauthorized', status };
  if (status === 403) {
    const e = errorOf(r.body);
    const detail = e.code === 'oauth_scope_insufficient' || /scope/i.test(e.message) ? 'scope' as const
      : /expired|revoked|invalid/i.test(`${e.code} ${e.message}`) ? 'expired' as const : undefined;
    return { ok: false, reason: 'forbidden', status, ...(detail ? { detail } : {}) };
  }
  if (status === 429) return { ok: false, reason: 'rate-limited', status, ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}) };
  return { ok: false, reason: 'server', status };
}

const MIN = 60_000;
const AUTH_WAIT_MS = 6 * 60 * MIN;
/**
 * When an account may be read again after `result`. `failures` counts the failed reads in a row,
 * this one included. A 429 waits for Retry-After when the header is there, else 4, 8, 16, 32 and
 * at most 60 minutes. `forbidden` and `unauthorized` wait 6 hours (the gauge reads at once when
 * the token changes or the owner asks). Every other failure waits 4, 8, 16 and at most 30 minutes.
 */
export function nextReadAfter(result: UsageReadResult, failures: number, now: number): number {
  if (result.ok) return now;
  const step = 4 * MIN * 2 ** Math.min(10, Math.max(0, failures - 1));
  if (result.reason === 'rate-limited') return now + (result.retryAfterMs ?? Math.min(step, 60 * MIN));
  if (result.reason === 'forbidden' || result.reason === 'unauthorized') return now + AUTH_WAIT_MS;
  return now + Math.min(step, 30 * MIN);
}

/** The failure for the log: the status and the body's error type and message. The token is cut out, whatever the body echoes. */
function failureLine(r: Answer | null, token: string): string {
  if (!r) return 'no answer';
  const e = errorOf(r.body);
  const clean = (t: string) => t.split(token).join('[token]').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[token]').replace(/\s+/g, ' ').slice(0, 200);
  return [`HTTP ${r.status}`, clean(e.type), clean(e.message)].filter(Boolean).join(' ').replace(/^(HTTP \d+ \S+) (.+)$/, '$1: $2');
}

export type ClaudeUsageReader = ((accountId?: string) => Promise<UsageReadResult>) & {
  /** The limit resets from the account's last good read, or null. */
  credits: (accountId?: string) => ResetCredits | null;
};

/** One read for one account: fetch the usage (and, hourly, the plan name), record it. `ok` when figures were recorded; else why not. */
export function createClaudeUsageReader(d: ClaudeUsageDeps): ClaudeUsageReader {
  const now = d.now ?? Date.now;
  const f = d.fetch ?? fetch;
  const log = d.log ?? ((l: string) => console.log(l));
  const profiles = new Map<string, { at: number; plan?: string }>();
  const lastFailure = new Map<string, string>();
  const resets = new Map<string, ResetCredits | null>();
  const read = async (accountId = 'cli'): Promise<UsageReadResult> => {
    const token = await d.token(accountId);
    if (!token) return { ok: false, reason: 'no-token' };
    const r = await getJson(f, USAGE_READ_URL, token);
    if (!r || r.status !== 200 || !r.body) {
      const why = failureLine(r, token);
      if (why !== lastFailure.get(accountId)) { log(`[usage] Claude usage read failed (${accountId}): ${why}`); lastFailure.set(accountId, why); }
      return failureOf(r);
    }
    lastFailure.delete(accountId);
    const { windows, extras } = parseClaudeUsage(r.body);
    if (!Object.keys(windows).length) return { ok: false, reason: 'server', status: 200 };
    resets.set(accountId, parseClaudeResets(r.body));
    const key = createHash('sha256').update(token).digest('hex').slice(0, 12);
    const t = now();
    let profile = profiles.get(key);
    if (!profile || t - profile.at > PROFILE_TTL_MS) {
      const p = await getJson(f, PROFILE_URL, token);
      const plan = p?.status === 200 ? planOfProfile(p.body) : undefined;
      profile = { at: t, plan: plan ?? profile?.plan };
      profiles.set(key, profile);
    }
    // The body lists every window the account has: replace, so a window that went away does not linger.
    d.snapshots.record('claude-code', d.accountFor('claude-code', accountId), windows, t, profile.plan, true, extras, accountId);
    return { ok: true };
  };
  return Object.assign(read, { credits: (accountId = 'cli') => resets.get(accountId) ?? null });
}
