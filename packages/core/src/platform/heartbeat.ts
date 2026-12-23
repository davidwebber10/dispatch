import { boxCapabilities } from './capabilities.js';
import { osBoxToken } from './box-secrets.js';
import { currentProfile } from '../os/profile.js';
import type Database from 'better-sqlite3';
import { getReportedVersion } from '../update/version.js';
import { collectIdleInfo, type IdleInfo, type PluginJobsInfo } from '../os/idle-info.js';
import type { HeartbeatDisk, HeartbeatLimits } from './fleet-stats.js';
import type { HeartbeatMemory } from '../os/memory-guard-host.js';

/**
 * Publishes a small per-box state projection to OS.
 *
 * The box keeps SQLite as its system of record (design §4.4.5) — durability is
 * already handled, because $HOME is EFS. What OS cannot do is *read* that state
 * while the box is asleep or slow, and it needs to: the notifications bell, the
 * fleet view and the rate-limit view all want "how many of this user's threads
 * need input?" without a round trip into the box.
 *
 * So this is a projection, explicitly a CACHE and not a source of truth: it may be
 * one interval stale, which is fine for a bell badge and wrong for anything
 * transactional.
 *
 * Note it is deliberately NOT load-bearing for lifecycle decisions. Boxes are
 * always-on (design §8), so nothing here can stop a box mid-run — an earlier design
 * had the heartbeat driving idle-stop, which made a wrong reading destroy work.
 */

export interface BoxHeartbeat {
  ownerEmail: string | null;
  boxId: string | null;
  at: string;
  authenticated: boolean;
  threads: {
    total: number;
    working: number;
    needsInput: number;
    error: number;
    /** Of `working`: the threads of a host's automation run (sessions/thread-origin.ts). */
    automationRuns?: number;
  };
  /**
   * The newest real activity (os/idle-info.ts): a person's message, a thread turn, an automation run.
   * The heartbeat, the OS poll and an open page never move it. OS's idle sleep reads it.
   */
  lastActivityAt: string | null;
  /** Work this box starts by itself on a timer (os/idle-info.ts). OS never sleeps a box with work due. */
  automations?: IdleInfo['automations'];
  /** Whether OS-brokered tools resolved on the last attempt (design §4.2.1). */
  toolsReachable: boolean;
  /** What this build enforces (platform/capabilities.ts): OS refuses an older image for a business person. */
  capabilities?: string[];
  /** The profile the box applies now (OS's live answer, else DISPATCH_PROFILE). */
  profile?: string;
  /**
   * Dispatch version this box is running.
   *
   * The control plane cannot infer it: the task definition names an image, and an
   * image tag is not proof of what is inside a container that may have been
   * started weeks ago. Reporting it is what lets the fleet view answer "who is
   * behind?" and the update check answer "is the built image newer than me?".
   */
  version?: string;
  /**
   * Trailing-7-day token usage, split by model.
   *
   * The fleet's binding constraint is weekly RATE LIMITS, not spend — subscriptions
   * are flat-fee, and an exhausted weekly cap also costs the user Claude in the chat
   * app. Split by model because a Sonnet token and an Opus token consume very
   * different fractions of that cap.
   */
  usage7d?: { inputTokens: number; outputTokens: number; turns: number };
  usageByModel7d?: Array<{ model: string; inputTokens: number; outputTokens: number; turns: number }>;
  /** For OS fleet management (contract "Fleet management"), each optional: absent is "unknown" there. */
  /** The rolling last 24 hours (the "turns per day" chart). */
  usage24h?: { inputTokens: number; outputTokens: number; turns: number };
  /** The usage gauge, compact: the worst account's weekly and session use, 0 to 100 (platform/fleet-stats.ts). */
  usageLimits?: HeartbeatLimits;
  /** The home's use in bytes; `state`: the state volume's, when it is another file system. */
  disk?: HeartbeatDisk;
  /**
   * The box's memory, from the memory guard (os/memory-guard-host.ts); absent when the guard is off.
   * `usedMb` leaves out the file cache; `peakMb` is the highest since the last beat the platform accepted.
   */
  memory?: HeartbeatMemory;
}

export interface HeartbeatOptions {
  baseUrl?: string;
  boxToken?: string;
  ownerEmail?: string;
  boxId?: string;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Called with a beat the platform accepted (the memory guard starts its peak again). */
  onAccepted?: (beat: BoxHeartbeat) => void;
}

/** Collect the projection from the terminals table. Cheap: one small scan. */
export function collectHeartbeat(
  db: Database.Database,
  extra: { authenticated: boolean; toolsReachable: boolean; ownerEmail?: string; boxId?: string; pluginJobs?: PluginJobsInfo },
): BoxHeartbeat {
  let rows: Array<{ status: string; last_activity_at: string | null }> = [];
  try {
    rows = db
      .prepare(`SELECT status, last_activity_at FROM terminals WHERE archived_at IS NULL`)
      .all() as any;
  } catch {
    // A projection must never take the daemon down; an empty reading is honest enough.
    rows = [];
  }
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  const idle = collectIdleInfo(db, extra.pluginJobs);

  return {
    ownerEmail: extra.ownerEmail ?? null,
    boxId: extra.boxId ?? null,
    at: new Date().toISOString(),
    authenticated: extra.authenticated,
    threads: {
      total: rows.length,
      working: count('working'),
      needsInput: count('needs_input'),
      error: count('error'),
      automationRuns: idle.automationRuns,
    },
    lastActivityAt: idle.lastActivityAt,
    automations: idle.automations,
    toolsReachable: extra.toolsReachable,
    version: getReportedVersion(),
    capabilities: boxCapabilities(),
    profile: currentProfile(),
  };
}

export class HeartbeatService {
  private timer: NodeJS.Timeout | null = null;
  private readonly baseUrl?: string;
  private readonly boxToken?: string;
  private readonly ownerEmail?: string;
  private readonly boxId?: string;
  private readonly intervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onAccepted?: (beat: BoxHeartbeat) => void;

  constructor(
    private readonly db: Database.Database,
    private readonly probe: () => {
      authenticated: boolean;
      toolsReachable: boolean;
      usage7d?: BoxHeartbeat['usage7d'];
      usageByModel7d?: BoxHeartbeat['usageByModel7d'];
      usage24h?: BoxHeartbeat['usage24h'];
      usageLimits?: BoxHeartbeat['usageLimits'];
      disk?: BoxHeartbeat['disk'];
      memory?: BoxHeartbeat['memory'];
      pluginJobs?: PluginJobsInfo;
    },
    opts: HeartbeatOptions = {},
  ) {
    this.onAccepted = opts.onAccepted;
    this.baseUrl = (opts.baseUrl ?? process.env.OS_BASE_URL)?.replace(/\/+$/, '') || undefined;
    this.boxToken = opts.boxToken ?? osBoxToken();
    this.ownerEmail = opts.ownerEmail ?? process.env.DISPATCH_OWNER_EMAIL;
    this.boxId = opts.boxId ?? process.env.DISPATCH_BOX_ID;
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
  }

  get enabled(): boolean { return Boolean(this.baseUrl && this.boxToken); }

  current(): BoxHeartbeat {
    const probe = this.probe();
    return {
      ...collectHeartbeat(this.db, {
        authenticated: probe.authenticated,
        toolsReachable: probe.toolsReachable,
        pluginJobs: probe.pluginJobs,
        ownerEmail: this.ownerEmail,
        boxId: this.boxId,
      }),
      usage7d: probe.usage7d,
      usageByModel7d: probe.usageByModel7d,
      ...(probe.usage24h ? { usage24h: probe.usage24h } : {}),
      ...(probe.usageLimits ? { usageLimits: probe.usageLimits } : {}),
      ...(probe.disk ? { disk: probe.disk } : {}),
      ...(probe.memory ? { memory: probe.memory } : {}),
    };
  }

  /** Send one beat. Resolves false on any failure — a missed beat is not an error. */
  async send(): Promise<boolean> {
    if (!this.enabled) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const beat = this.current();
      const res = await this.fetchImpl(`${this.baseUrl}/api/dispatch/heartbeat`, {
        method: 'POST',
        // The owner header, like the other box → OS calls (contract 2026-11-11). The body also carries it.
        headers: { 'Content-Type': 'application/json', 'x-dispatch-box-token': this.boxToken!, ...(this.ownerEmail ? { 'x-dispatch-owner': this.ownerEmail } : {}) },
        body: JSON.stringify(beat),
        signal: controller.signal,
      });
      if (res.ok) { try { this.onAccepted?.(beat); } catch { /* a beat is never lost to a listener */ } }
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    void this.send();
    this.timer = setInterval(() => { void this.send(); }, this.intervalMs);
    // Don't hold the process open for a projection.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
