// packages/core/src/limits/claude-get-usage.ts
// Claude's usage figures on a hosted box, without a token and without a model turn (2026-11-11).
//
// A hosted box never reads Claude's credential (auth/claude-cli-login.ts), so the token-based reader
// (claude-usage.ts) is off there, and the tiny-turn probe (claude-probe.ts) costs a model call. Claude
// Code answers a control request on a `--input-format stream-json` session with no turn at all:
//   → {"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true}}
//   ← {"type":"control_response","response":{"subtype":"success","request_id":"u1","response":{
//        "subscription_type":"max","rate_limits":{"five_hour":null,"seven_day":{"utilization":2,"resets_at":"…"},
//        "limits":[…],"extra_usage":{…}},"behaviors":null,"session":{…}}}}
// The windows, `limits[]` and `extra_usage` all sit INSIDE `rate_limits` (2026-12-21, both logins read): the same
// fields as the `/api/oauth/usage` body, so the same parser reads them (claude-usage.ts, parseClaudeUsage). A window
// the account does not have is `null` (an Ultra account has no `five_hour`). `utilization` is 0-100 here (the
// stream's rate_limit_event uses 0-1). The schema marks this request Experimental: anything we do not recognise
// gives no figures, never an error.
// The other source on a hosted box is the `rate_limit_event` every structured turn already emits
// (wire-limits.ts), so this child runs only when the figures are stale.
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';
import type { LimitSnapshots, LimitWindows, ProviderExtras } from './snapshot.js';
import { parseClaudeUsage } from './claude-usage.js';

export type GetUsageSpawn = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => ChildProcessWithoutNullStreams;

export const GET_USAGE_ARGS = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--strict-mcp-config', '--setting-sources', '', '--tools', '', '--no-session-persistence',
];

/**
 * Windows and spend of a get_usage answer: its `rate_limits` object, read as an `/api/oauth/usage` body. `limits[]`
 * and `extra_usage` are read from beside `rate_limits` when they are not inside it (an older shape). Unknown shapes give {}.
 */
export function usageFromGetUsage(resp: any): { windows: LimitWindows; extras: ProviderExtras } {
  const rl = resp?.rate_limits && typeof resp.rate_limits === 'object' ? resp.rate_limits : {};
  const body = { ...rl };
  if (body.limits == null && resp?.limits != null) body.limits = resp.limits;
  if (body.extra_usage == null && resp?.extra_usage != null) body.extra_usage = resp.extra_usage;
  return parseClaudeUsage(body);
}

/** `subscription_type` as a plan name (`max` is `Max`), or undefined. The last choice for a plan name. */
export function planOfSubscription(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v.charAt(0).toUpperCase() + v.slice(1) : undefined;
}

export interface GetUsageDeps {
  snapshots: Pick<LimitSnapshots, 'record' | 'get'>;
  accountFor: (provider: string, accountId?: string) => string;
  env: (accountId?: string) => Record<string, string>;
  /** The plan named in the account's own login folder (`.claude.json`); '' when it cannot be read. */
  folderPlan?: (accountId: string) => string;
  /** The plan the account list holds for an account, or undefined. */
  listedPlan?: (accountId: string) => string | undefined;
  /** The plan a read settled on. The account list saves it only when it changed (AccountsStore.updateClaude). */
  onPlan?: (accountId: string, plan: string) => void;
  spawn?: GetUsageSpawn;
  bin?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** Ask one short-lived `claude -p --input-format stream-json` for get_usage. True when figures were recorded. */
export function createClaudeGetUsageProbe(d: GetUsageDeps): (accountId?: string) => Promise<boolean> {
  const spawnFn: GetUsageSpawn = d.spawn ?? ((cmd, args, o) => nodeSpawn(cmd, args, { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams);
  return (accountId = 'cli') => new Promise<boolean>((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    // Never a token: the CLI's own login in its own config dir (the account's env carries CLAUDE_CONFIG_DIR).
    const env = { ...process.env, ...d.env(accountId), CLAUDE_CODE_OAUTH_TOKEN: '' } as NodeJS.ProcessEnv;
    try { child = spawnFn(d.bin ?? 'claude', GET_USAGE_ARGS, { env, cwd: os.tmpdir() }); } catch { resolve(false); return; }
    let buf = '';
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* closed */ }
      setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } }, 2000).unref?.();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), d.timeoutMs ?? 20_000);
    timer.unref?.();
    child.on('error', () => finish(false));
    child.on('exit', () => finish(false));
    child.stderr.on('data', () => { /* drained, never logged: it can name the account */ });
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.includes('control_response')) continue;
        try {
          const ev = JSON.parse(line);
          const r = ev?.response;
          if (ev?.type !== 'control_response' || r?.request_id !== 'dispatch-usage') continue;
          if (r.subtype !== 'success') return finish(false);
          const { windows, extras } = usageFromGetUsage(r.response);
          // Nothing parsed (a reshaped answer): record nothing. A full read below replaces, so it must never wipe.
          if (!Object.keys(windows).length) return finish(false);
          const account = d.accountFor('claude-code', accountId);
          // The plan: the login folder's own name; else the one already known; only for an account with none yet,
          // `subscription_type`. A failed folder read gives '' and must not flip a known "Ultra" to "Max".
          const known = d.snapshots.get('claude-code', account, accountId)?.plan ?? d.listedPlan?.(accountId);
          const plan = d.folderPlan?.(accountId) || known || planOfSubscription(r.response?.subscription_type);
          // A full read lists every window the account has (a null one is a window it does not have): replace, so a
          // window that went away, or one filed here by mistake, does not linger. The stream still merges.
          d.snapshots.record('claude-code', account, windows, (d.now ?? Date.now)(), plan, true, extras, accountId);
          // Its own guard: a failed save of accounts.json must not turn a read that worked into a failed probe.
          if (plan) { try { d.onPlan?.(accountId, plan); } catch { /* the figures are recorded; the plan name is saved at the next read */ } }
          return finish(true);
        } catch { /* a partial or foreign line */ }
      }
    });
    try {
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'dispatch-usage', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
    } catch { finish(false); }
  });
}
