// packages/core/src/limits/agy-poll.ts
// Antigravity's limits straight from Antigravity (spec 2026-12-08, 5.4). `agy usage --json` prints the
// account's weekly limit for each model group: a `remaining_fraction` and a `reset_time` for each bucket.
// One short-lived process per read, with the environment a thread of the account starts with (HOME is
// the account folder for an added account), as codex-poll.ts asks Codex.
//
// Any other print (the signed-out sentence, an error status, no group, a bucket with no fraction)
// records nothing: the earlier figure stays, and no NaN reaches the menu.
import { execFile } from 'child_process';
import { agyCommand } from '../setup/agy-path.js';
import type { LimitSnapshots, LimitWindows, UsageGroup } from './snapshot.js';

const TIMEOUT_MS = 15_000;

const percentUsed = (remaining: number): number => Math.min(100, Math.max(0, (1 - remaining) * 100));
const resetOf = (v: unknown): number | null => {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * The windows and model groups of one `agy usage --json` print, or null when it holds no figure.
 * A `weekly` bucket is the `seven_day` window; another bucket keeps its own window name (else its id).
 * With more than one bucket for one window, the window is the one with the most used (the worst case
 * for the warning, the ring and the menu); each group keeps its own figure.
 */
export function parseAgyUsage(text: string): { windows: LimitWindows; groups: UsageGroup[] } | null {
  let json: any;
  try { json = JSON.parse(text); } catch { return null; }
  if (!json || typeof json !== 'object' || json.status !== 'SUCCESS') return null;
  const groups = json.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const windows: LimitWindows = {};
  const out: UsageGroup[] = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.buckets)) continue;
    const name = typeof g.name === 'string' && g.name ? g.name : 'Models';
    for (const b of g.buckets) {
      if (!b || typeof b !== 'object') continue;
      const remaining = b.remaining_fraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
      const window = typeof b.window === 'string' && b.window ? b.window : typeof b.id === 'string' && b.id ? b.id : 'limit';
      const key = window === 'weekly' ? 'seven_day' : window;
      const usedPercent = percentUsed(remaining);
      const resetsAt = resetOf(b.reset_time);
      out.push({ name, window, usedPercent, resetsAt });
      const held = windows[key];
      if (!held || (held.usedPercent ?? -1) < usedPercent) windows[key] = { usedPercent, resetsAt };
    }
  }
  return out.length ? { windows, groups: out } : null;
}

export interface AgyPollDeps {
  snapshots: LimitSnapshots;
  accountFor: (provider: string, accountId?: string) => string;
  /** The env of a thread of this account (HOME for an added account), on the daemon's own. */
  env: (accountId: string) => Record<string, string>;
  now?: () => number;
  /** For tests: the text that `agy usage --json` printed, or null when it could not run. */
  run?: (accountId: string) => Promise<string | null>;
  /** For tests: the program to start (default: agyCommand(), the full path of the install). */
  command?: () => string;
}

export type AgyPoll = (accountId?: string) => Promise<boolean>;

/** The print of `agy usage --json`, also when it exits with an error (the signed-out sentence does). Null when it could not start. */
function runAgyUsage(command: string, env: Record<string, string>): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(command, ['usage', '--json'], { env, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (_err, stdout) => {
        const text = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        resolve(text.trim() ? text : null);
      });
    } catch { resolve(null); }
  });
}

export function createAgyPoll(d: AgyPollDeps): AgyPoll {
  const now = d.now ?? Date.now;
  const run = d.run ?? ((accountId: string) => runAgyUsage((d.command ?? agyCommand)(), d.env(accountId)));
  return async (accountId = 'cli') => {
    let text: string | null;
    try { text = await run(accountId); } catch { return false; }
    const parsed = text === null ? null : parseAgyUsage(text);
    if (!parsed) return false;
    return d.snapshots.record('antigravity', d.accountFor('antigravity', accountId), parsed.windows, now(), undefined, true, { groups: parsed.groups }, accountId);
  };
}
