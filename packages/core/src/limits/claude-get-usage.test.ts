import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { LimitSnapshots } from './snapshot.js';
import { AccountsStore } from '../auth/accounts.js';
import { claudePlanName } from './account.js';
import { createClaudeGetUsageProbe, usageFromGetUsage, planOfSubscription, GET_USAGE_ARGS } from './claude-get-usage.js';

function fakeClaude(answer: (req: any) => string | null) {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const spawn = vi.fn((_c: string, args: string[], o: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: o.env });
    const c: any = new EventEmitter();
    c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.stdin = new Writable({ write: (chunk, _e, cb) => { const out = answer(JSON.parse(chunk.toString())); if (out) c.stdout.write(out + '\n'); cb(); } });
    c.kill = () => true;
    return c;
  });
  return { spawn, calls };
}
const answerWith = (response: unknown) => fakeClaude(() => JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'dispatch-usage', response } }));

/** The Personal Ultra login's real get_usage answer, 2026-12-21 18:57 UTC (plan 2026-12-21, 1.1). No five_hour window. */
const ULTRA = {"session":{"total_cost_usd":0,"total_api_duration_ms":0,"total_duration_ms":502,"total_lines_added":0,"total_lines_removed":0,"model_usage":{}},"subscription_type":"max","rate_limits_available":true,"rate_limits":{"five_hour":null,"seven_day":{"utilization":2,"utilization_precise":1.7,"resets_at":"2026-12-26T07:00:00+00:00","limit_dollars":null,"used_dollars":null,"remaining_dollars":null,"locked_reason":null},"seven_day_oauth_apps":null,"seven_day_opus":null,"seven_day_sonnet":null,"seven_day_cowork":null,"seven_day_omelette":null,"tangelo":null,"iguana_necktie":null,"omelette_promotional":null,"nimbus_quill":null,"cinder_cove":null,"copper_kite":null,"brass_thimble":null,"harbor_lantern":null,"maple_sundial":null,"wattle_ember":null,"promo_credits":null,"amber_ladder":null,"granite_teacup":null,"amber_cistern":null,"amber_cistern_offer":null,"juniper_tide":null,"cedar_ember":null,"starry_waterfall":null,"amber_gauge":null,"pace":null,"indicator":null,"message_limit":null,"usage_scopes":null,"extra_usage":{"is_enabled":false,"monthly_limit":null,"used_credits":null,"utilization":null,"currency":null,"decimal_places":null,"disabled_reason":null,"user_disabled":false,"spend_limit_reached":false,"credits_can_pay":"no","credits_ever_enabled":false,"daily":null,"weekly":null},"limits":[{"kind":"weekly_all","group":"weekly","percent":2,"severity":"normal","resets_at":"2026-12-26T07:00:00+00:00","scope":null,"is_active":true,"percent_precise":1.7},{"kind":"weekly_scoped","group":"weekly","percent":0,"severity":"normal","resets_at":"2026-12-26T07:00:00+00:00","scope":{"model":{"id":null,"display_name":"Fable"},"surface":null},"is_active":false,"percent_precise":0,"scope_key":"fable"}],"meter":{"show_from":70,"warning":75,"critical":90},"spend":{"used":{"amount_minor":0,"currency":"USD","exponent":2},"limit":null,"percent":0,"severity":"normal","enabled":false,"disabled_reason":null,"cap":null,"balance":null,"auto_reload":null,"disclaimer":"Usage credits cover you when you hit your plan limits. [Learn more](https://support.claude.com/articles/12429409)","can_purchase_credits":false,"can_toggle":false,"spent":null,"newest_in_app_pack":null},"member_dashboard_available":false,"usage_credits_settings_path":null,"seven_day_breakdown":{"as_of":"2026-12-21T18:57:31.716921+00:00","window_started_at":"2026-12-19T07:00:00+00:00","rows":[{"key":"claude_code","display_name":"Claude Code","percent":100,"percent_of_limit":2},{"key":"chat","display_name":"Chats","percent":0,"percent_of_limit":0},{"key":"cowork","display_name":"Cowork","percent":0,"percent_of_limit":0},{"key":"other","display_name":"Other","percent":0,"percent_of_limit":0}]},"weekly_scoped_shares":[{"limit_index":1,"used_percent_of_weekly":0,"allowance_percent_of_weekly":50}],"model_scoped":[{"display_name":"Fable","utilization":0,"utilization_precise":0,"resets_at":"2026-12-26T07:00:00+00:00"}]},"behaviors":null};

/**
 * The Team login's answer the same day, in the same shape (plan 2026-12-21, 1.1: five_hour 100% resetting 20:10 UTC,
 * seven_day 11%, limits[] `session` 100% critical, `weekly_all` 11%, Fable 8%). Only the fields Dispatch reads.
 */
const TEAM = {
  subscription_type: 'team', rate_limits_available: true, behaviors: null, session: { total_cost_usd: 0 },
  rate_limits: {
    five_hour: { utilization: 100, utilization_precise: 100, resets_at: '2026-12-21T20:10:00+00:00' },
    seven_day: { utilization: 11, utilization_precise: 11.2, resets_at: '2026-12-26T07:00:00+00:00' },
    seven_day_opus: null, seven_day_sonnet: null,
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
    limits: [
      { kind: 'session', group: 'session', percent: 100, severity: 'critical', resets_at: '2026-12-21T20:10:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: 11, severity: 'normal', resets_at: '2026-12-26T07:00:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_scoped', group: 'weekly', percent: 8, severity: 'normal', resets_at: '2026-12-26T07:00:00+00:00', scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false },
    ],
    meter: { show_from: 70, warning: 75, critical: 90 },
  },
};

const NOW = Date.parse('2026-12-21T19:00:00Z');

describe('Claude usage without the token (get_usage)', () => {
  test('one control request, no model turn, no token; the windows are recorded as a full read', async () => {
    const { spawn, calls } = fakeClaude((req) => {
      expect(req).toEqual({ type: 'control_request', request_id: 'dispatch-usage', request: { subtype: 'get_usage', skip_behaviors: true } });
      return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'dispatch-usage', response: { subscription_type: 'max', rate_limits: { five_hour: { utilization: 13, resets_at: 1_900_000_000 }, seven_day: { utilization: 40.5, resets_at: '2030-01-01T00:00:00Z' } }, limits: [] } } });
    });
    const record = vi.fn();
    const probe = createClaudeGetUsageProbe({ snapshots: { record, get: () => null } as any, accountFor: () => 'claude-code', env: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-x' }), spawn: spawn as any });
    expect(await probe()).toBe(true);
    expect(calls[0].args).toEqual(GET_USAGE_ARGS);
    expect(calls[0].args).not.toContain('--model');
    expect(calls[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
    const windows = record.mock.calls[0][2];
    expect(windows.five_hour).toEqual({ usedPercent: 13, resetsAt: 1_900_000_000_000 });
    expect(windows.seven_day.usedPercent).toBe(40.5);
    expect(record.mock.calls[0][4]).toBe('Max'); // no folder plan, none known: subscription_type
    expect(record.mock.calls[0][5]).toBe(true); // replace
  });

  test('an error answer or an unknown shape records nothing', async () => {
    const record = vi.fn();
    const err = fakeClaude(() => JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'dispatch-usage', error: 'nope' } }));
    expect(await createClaudeGetUsageProbe({ snapshots: { record, get: () => null } as any, accountFor: () => 'x', env: () => ({}), spawn: err.spawn as any })()).toBe(false);
    const odd = answerWith({});
    expect(await createClaudeGetUsageProbe({ snapshots: { record, get: () => null } as any, accountFor: () => 'x', env: () => ({}), spawn: odd.spawn as any })()).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });

  test('a CLI that never answers times out', async () => {
    const { spawn } = fakeClaude(() => null);
    expect(await createClaudeGetUsageProbe({ snapshots: { record: vi.fn(), get: () => null } as any, accountFor: () => 'x', env: () => ({}), spawn: spawn as any, timeoutMs: 20 })()).toBe(false);
  });

  test('usageFromGetUsage clamps and skips empty windows', () => {
    expect(usageFromGetUsage({ rate_limits: { five_hour: { utilization: 130 }, x: {} } }).windows).toEqual({ five_hour: { usedPercent: 100, resetsAt: null } });
  });
});

describe('the get_usage answer is read from rate_limits (plan 2026-12-21, 2.4)', () => {
  test('Ultra: the weekly and the Fable weekly windows, no five_hour', () => {
    const { windows } = usageFromGetUsage(ULTRA);
    expect(Object.keys(windows).sort()).toEqual(['seven_day', 'seven_day_fable']);
    expect(windows.seven_day).toEqual({ usedPercent: 2, resetsAt: Date.parse('2026-12-26T07:00:00Z') });
    expect(windows.seven_day_fable).toEqual({ usedPercent: 0, resetsAt: Date.parse('2026-12-26T07:00:00Z') });
  });

  test('Team: five_hour at 100%, the weekly, and the Fable weekly', () => {
    const { windows } = usageFromGetUsage(TEAM);
    expect(windows.five_hour).toEqual({ usedPercent: 100, resetsAt: Date.parse('2026-12-21T20:10:00Z') });
    expect(windows.seven_day.usedPercent).toBe(11);
    expect(windows.seven_day_fable.usedPercent).toBe(8);
  });

  test('a reset time in epoch seconds, in ms, and as an ISO string all parse, in limits[] too', () => {
    const { windows } = usageFromGetUsage({ rate_limits: {
      five_hour: { utilization: 5, resets_at: 1_900_000_000 },
      seven_day: { utilization: 6, resets_at: 1_900_000_000_000 },
      limits: [{ kind: 'weekly_scoped', percent: 7, resets_at: '2030-01-01T00:00:00Z', scope: { model: { display_name: 'Fable' } } }],
    } });
    expect(windows.five_hour.resetsAt).toBe(1_900_000_000_000);
    expect(windows.seven_day.resetsAt).toBe(1_900_000_000_000);
    expect(windows.seven_day_fable.resetsAt).toBe(Date.parse('2030-01-01T00:00:00Z'));
  });

  test('the older shape, limits[] and extra_usage beside rate_limits, still parses', () => {
    const { windows, extras } = usageFromGetUsage({
      rate_limits: { seven_day: { utilization: 40, resets_at: 1_900_000_000 } },
      limits: [{ kind: 'weekly_scoped', percent: 9, resets_at: 1_900_000_000, scope: { model: { display_name: 'Fable' } } }],
      extra_usage: { is_enabled: true, used_credits: 1234, monthly_limit: 5000, utilization: 24.68, currency: 'USD' },
    });
    expect(windows.seven_day_fable).toEqual({ usedPercent: 9, resetsAt: 1_900_000_000_000 });
    expect(extras.spend).toEqual({ usedMinor: 1234, limitMinor: 5000, currency: 'USD' });
  });

  test('extra_usage inside rate_limits is spend, never a window named extra_usage', () => {
    const { windows, extras } = usageFromGetUsage({ rate_limits: {
      seven_day: { utilization: 1, resets_at: 1_900_000_000 },
      extra_usage: { is_enabled: true, used_credits: 50, monthly_limit: null, utilization: 10, currency: 'USD' },
    } });
    expect(windows.extra_usage).toBeUndefined();
    expect(extras.spend).toEqual({ usedMinor: 50, limitMinor: null, currency: 'USD' });
  });

  test('planOfSubscription names the plan', () => {
    expect(planOfSubscription('max')).toBe('Max');
    expect(planOfSubscription('team')).toBe('Team');
    expect(planOfSubscription(null)).toBeUndefined();
  });
});

describe('a get_usage read against the real snapshot store', () => {
  let db: Database.Database;
  let snapshots: LimitSnapshots;
  beforeEach(() => { db = new Database(':memory:'); initSchema(db); snapshots = new LimitSnapshots(db); });
  afterEach(() => db.close());
  const probeWith = (body: unknown, extra: Partial<Parameters<typeof createClaudeGetUsageProbe>[0]> = {}) =>
    createClaudeGetUsageProbe({ snapshots, accountFor: () => 'acct:u1', env: () => ({}), spawn: answerWith(body).spawn as any, now: () => NOW, ...extra });

  test('the read replaces: a misfiled five_hour on the Ultra account is gone after its first read', async () => {
    // A Team figure filed under the Ultra account by the old attribution (plan 1.2, step 6).
    snapshots.record('claude-code', 'acct:u1', { five_hour: { usedPercent: 100, resetsAt: Date.parse('2026-12-21T20:10:00Z') } }, NOW - 60_000, undefined, false, undefined, 'u1');
    expect(await probeWith(ULTRA, { folderPlan: () => 'Ultra' })('u1')).toBe(true);
    const s = snapshots.get('claude-code', 'acct:u1', 'u1')!;
    expect(Object.keys(s.windows).sort()).toEqual(['seven_day', 'seven_day_fable']);
    expect(s.plan).toBe('Ultra');
  });

  test('an answer with no window parsed records nothing and wipes nothing', async () => {
    snapshots.record('claude-code', 'acct:u1', { seven_day: { usedPercent: 20, resetsAt: Date.parse('2026-12-26T07:00:00Z') } }, NOW - 60_000, 'Ultra', false, undefined, 'u1');
    const before = JSON.stringify(snapshots.get('claude-code', 'acct:u1', 'u1'));
    expect(await probeWith({ subscription_type: 'max', rate_limits: { five_hour: null, seven_day: null, limits: [] } })('u1')).toBe(false);
    expect(await probeWith({ subscription_type: 'max', rate_limits: 'reshaped' })('u1')).toBe(false);
    expect(JSON.stringify(snapshots.get('claude-code', 'acct:u1', 'u1'))).toBe(before);
  });
});

describe('the plan name of a folder account (plan 2026-12-21, 2.5)', () => {
  let root: string;
  let db: Database.Database;
  let snapshots: LimitSnapshots;
  let accounts: AccountsStore;
  let configDir: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'get-usage-plan-'));
    db = new Database(':memory:'); initSchema(db);
    snapshots = new LimitSnapshots(db);
    accounts = new AccountsStore(path.join(root, 'data'), path.join(root, 'home'));
    configDir = path.join(root, 'ultra');
    fs.mkdirSync(configDir, { recursive: true });
    accounts.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir, plan: 'Max_20x' });
  });
  afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const writeLogin = (text: string) => fs.writeFileSync(path.join(configDir, '.claude.json'), text);
  const GOOD = JSON.stringify({ oauthAccount: { accountUuid: 'p1', planDisplayName: 'Ultra', organizationType: 'claude_max' } });

  test('a failed read between two good ones: no flip to the fallback, and accounts.json is written once with no read loop', async () => {
    let writes = 0;
    let reads = 0;
    const plans: (string | undefined)[] = [];
    const pending: Promise<boolean>[] = [];
    const probe = createClaudeGetUsageProbe({
      snapshots, accountFor: () => 'acct:u1', env: () => ({}), now: () => NOW + reads,
      spawn: ((...a: Parameters<ReturnType<typeof answerWith>['spawn']>) => { reads += 1; return answerWith(ULTRA).spawn(...a); }) as any,
      folderPlan: () => claudePlanName({ CLAUDE_CONFIG_DIR: configDir }),
      listedPlan: (id) => accounts.claudePlan(id),
      onPlan: (id, plan) => accounts.updateClaude(id, { plan }),
    });
    // As the gauge does: a save of the account list reads every Claude account again (wire-limits.ts, accountsChanged).
    accounts.onChange(() => { writes += 1; pending.push(probe('u1')); });
    const readNow = async () => { await probe('u1'); while (pending.length) await pending.shift(); plans.push(snapshots.get('claude-code', 'acct:u1', 'u1')?.plan); };

    writeLogin(GOOD);
    await readNow();
    expect(accounts.claudePlan('u1')).toBe('Ultra');
    writeLogin('{ not json, the CLI is writing it');
    await readNow();
    writeLogin(GOOD + ' ');
    await readNow();
    expect(plans).toEqual(['Ultra', 'Ultra', 'Ultra']); // never "Max" (subscription_type) and never "Max_20x"
    expect(accounts.claudePlan('u1')).toBe('Ultra');
    expect(writes).toBe(1); // Max_20x -> Ultra, once
    expect(reads).toBe(4); // three asked, one after the single write; the second read wrote nothing, so no more
  });

  test('subscription_type names a plan only for an account with none yet', async () => {
    const fresh = new AccountsStore(path.join(root, 'data2'), path.join(root, 'home'));
    fresh.upsertClaudeConfigDir({ id: 'u2', label: 'New', configDir: path.join(root, 'none') });
    const probe = createClaudeGetUsageProbe({
      snapshots, accountFor: () => 'acct:u2', env: () => ({}), now: () => NOW, spawn: answerWith(ULTRA).spawn as any,
      folderPlan: () => '', listedPlan: (id) => fresh.claudePlan(id), onPlan: (id, plan) => fresh.updateClaude(id, { plan }),
    });
    expect(await probe('u2')).toBe(true);
    expect(snapshots.get('claude-code', 'acct:u2', 'u2')?.plan).toBe('Max');
    expect(fresh.claudePlan('u2')).toBe('Max');
  });

  test('a failed save of the plan name does not fail the read: the figures stay and the probe answers true', async () => {
    const fresh = new AccountsStore(path.join(root, 'data3'), path.join(root, 'home'));
    fresh.upsertClaudeConfigDir({ id: 'u3', label: 'New', configDir: path.join(root, 'none3') });
    const probe = createClaudeGetUsageProbe({
      snapshots, accountFor: () => 'acct:u3', env: () => ({}), now: () => NOW, spawn: answerWith(ULTRA).spawn as any,
      folderPlan: () => '', listedPlan: (id) => fresh.claudePlan(id),
      onPlan: () => { throw new Error('EACCES: accounts.json is read-only'); },
    });
    expect(await probe('u3')).toBe(true);
    expect(snapshots.get('claude-code', 'acct:u3', 'u3')?.windows.seven_day?.usedPercent).toBeGreaterThan(0);
  });
});
