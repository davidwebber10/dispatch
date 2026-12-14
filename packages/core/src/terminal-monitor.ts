import type { EventBroadcaster } from './ws/events.js';
import type Database from 'better-sqlite3';
import * as sessionsDb from './db/sessions.js';
import * as terminalsDb from './db/terminals.js';
import { AuthUrlScanner } from './auth/url-detect.js';

interface TerminalStatus {
  terminalId: string;
  activity: 'busy' | 'idle';
  lastOutput: number;
  connectedAt: number;
  model?: string;
  context?: string;
  cost?: string;
  tokens?: string;
  percentage?: string;
  version?: string;
  sessionId?: string;
}

// Strip ANSI escape codes
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b\([A-Za-z]/g, '');
}

function parseStatusBar(text: string): Partial<TerminalStatus> {
  const stripped = stripAnsi(text);
  const result: Partial<TerminalStatus> = {};

  // Cost and tokens: "$0.22 (20,312 tokens)"
  const costMatch = stripped.match(/\$([0-9]+\.?[0-9]*)\s*\(([0-9,]+)\s*tokens?\)/);
  if (costMatch) {
    result.cost = '$' + costMatch[1];
    result.tokens = costMatch[2];
  }

  // Model and context: "Opus 4.6 (1M context)"
  const modelMatch = stripped.match(/(Opus|Sonnet|Haiku)\s+([0-9.]+)\s*\(([^)]*context)\)/);
  if (modelMatch) {
    result.model = `${modelMatch[1]} ${modelMatch[2]}`;
    result.context = modelMatch[3].replace('context', '').trim();
  }

  // Percentage: number followed by %
  const pctMatch = stripped.match(/(\d+)%/);
  if (pctMatch) {
    result.percentage = pctMatch[1] + '%';
  }

  // Version: v2.1.81
  const verMatch = stripped.match(/v(\d+\.\d+\.\d+)/);
  if (verMatch) {
    result.version = 'v' + verMatch[1];
  }

  // Session ID: id:783b4...
  const idMatch = stripped.match(/id:([a-f0-9]+)/);
  if (idMatch) {
    result.sessionId = idMatch[1];
  }

  return result;
}

export class TerminalMonitor {
  private statuses = new Map<string, TerminalStatus>();
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private burstBytes = new Map<string, number>();
  /** The last `terminal:activity` payload sent per terminal (serialized), to send only a change. */
  private lastSent = new Map<string, string>();
  private broadcaster: EventBroadcaster;
  private db: Database.Database | null = null;
  private onActivity?: (terminalId: string, activity: 'busy' | 'idle') => void;
  private onAuthUrl?: (terminalId: string, url: string) => void;
  private authUrls = new AuthUrlScanner();
  /** Optional real-activity signal (feeds ThreadAutoNamer.notifyActivity). Fires on the same edge as touchActivity, below — NOT on every busy/idle transition. */
  private onThreadActivity?: (terminalId: string) => void;
  private idleThresholdMs = 3000;
  /** Grace period after first tracking a terminal — ignore busy transitions */
  private connectionGraceMs = 5000;
  /** Minimum bytes of output before marking as busy (filters resize redraws & typing echo) */
  private busyThresholdBytes = 500;

  constructor(
    broadcaster: EventBroadcaster,
    db?: Database.Database,
    onActivity?: (terminalId: string, activity: 'busy' | 'idle') => void,
    onThreadActivity?: (terminalId: string) => void,
    /**
     * A sign-in URL the CLI printed rather than opened. Many CLIs never exec a browser at
     * all — a device-code grant just prints a URL and polls — so reading the output is the
     * only way those ever reach the operator. See auth/url-detect.ts.
     */
    onAuthUrl?: (terminalId: string, url: string) => void,
  ) {
    this.broadcaster = broadcaster;
    this.db = db || null;
    this.onActivity = onActivity;
    this.onThreadActivity = onThreadActivity;
    this.onAuthUrl = onAuthUrl;
  }

  /** Call this every time PTY output arrives for a terminal */
  onOutput(terminalId: string, data: string | Buffer) {
    const text = typeof data === 'string' ? data : data.toString('utf-8');
    const now = Date.now();

    // Relay any sign-in URL the CLI printed. Never let a detector fault break the output
    // path — this is best-effort convenience riding on the critical stream.
    if (this.onAuthUrl) {
      try {
        for (const url of this.authUrls.feed(terminalId, text)) this.onAuthUrl(terminalId, url);
      } catch { /* detection is best-effort */ }
    }

    let status = this.statuses.get(terminalId);
    if (!status) {
      status = { terminalId, activity: 'idle', lastOutput: now, connectedAt: now };
      this.statuses.set(terminalId, status);
    }

    const inGracePeriod = (now - status.connectedAt) < this.connectionGraceMs;

    // Track output volume — only mark busy after substantial output
    const currentBurst = (this.burstBytes.get(terminalId) || 0) + text.length;
    this.burstBytes.set(terminalId, currentBurst);

    if (status.activity === 'idle' && !inGracePeriod && currentBurst >= this.busyThresholdBytes) {
      status.activity = 'busy';
      this.broadcast(terminalId, status);
    }
    status.lastOutput = now;

    // Parse status bar info from the output
    const parsed = parseStatusBar(text);
    let changed = false;
    for (const [key, value] of Object.entries(parsed)) {
      if (value && (status as any)[key] !== value) {
        (status as any)[key] = value;
        changed = true;
      }
    }
    if (changed) {
      this.broadcast(terminalId, status);
    }

    // Reset idle timer
    const existing = this.idleTimers.get(terminalId);
    if (existing) clearTimeout(existing);
    this.idleTimers.set(terminalId, setTimeout(() => {
      if (status) {
        const wasBusy = status.activity === 'busy';
        status.activity = 'idle';
        this.burstBytes.set(terminalId, 0);
        // Stamp first, so the idle event carries the new stamp (the thread lists sort by it).
        const stamp = wasBusy ? this.stampActivity(terminalId) : undefined;
        this.broadcast(terminalId, status, stamp);
      }
    }, this.idleThresholdMs));
  }

  /**
   * Re-arm the connection grace window for a terminal — called when a client
   * attaches or resizes. The SIGWINCH/fit repaint that follows is passive output
   * (often well over busyThresholdBytes, so the byte filter alone can't catch it);
   * suppressing busy transitions for the grace period keeps "opened a thread" from
   * reading as "thread was active". A thread genuinely mid-turn keeps emitting past
   * the window and still stamps.
   */
  suppress(terminalId: string) {
    const now = Date.now();
    const status = this.statuses.get(terminalId);
    if (status) {
      status.connectedAt = now;
    } else {
      this.statuses.set(terminalId, { terminalId, activity: 'idle', lastOutput: now, connectedAt: now });
    }
    this.burstBytes.set(terminalId, 0);
  }

  /** Get current status for a terminal */
  getStatus(terminalId: string): TerminalStatus | undefined {
    return this.statuses.get(terminalId);
  }

  /** Remove tracking for a terminal */
  remove(terminalId: string) {
    this.authUrls.forget(terminalId);
    this.statuses.delete(terminalId);
    this.burstBytes.delete(terminalId);
    this.lastSent.delete(terminalId);
    const timer = this.idleTimers.get(terminalId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(terminalId);
  }

  /**
   * Bump last_activity_at only when this burst was real work — it crossed the busy threshold outside
   * the grace window. Attach/resize repaints end their burst still 'idle' (or grace-suppressed) and must
   * NOT stamp: unconditional stamping here is what made "last active" mean "last opened". The thread
   * STATUS column stays owned by the StatusService (Claude hooks / Codex notify) — writing 'waiting' here
   * on every output pause is what made status flap mid-turn, so we don't. Returns the new stamp.
   */
  private stampActivity(terminalId: string): string | undefined {
    if (!this.db) return undefined;
    try {
      const row = this.db.prepare('SELECT session_id FROM terminals WHERE id = ?').get(terminalId) as any;
      if (!row?.session_id) return undefined;
      terminalsDb.touchActivity(this.db, terminalId);
      sessionsDb.touchActivity(this.db, row.session_id);
      this.onThreadActivity?.(terminalId);
      return (this.db.prepare('SELECT last_activity_at FROM terminals WHERE id = ?').get(terminalId) as any)?.last_activity_at ?? undefined;
    } catch { return undefined; }
  }

  private broadcast(terminalId: string, status: TerminalStatus, lastActivityAt?: string) {
    this.onActivity?.(terminalId, status.activity);
    const event = {
      type: 'terminal:activity',
      terminalId,
      activity: status.activity,
      model: status.model || null,
      context: status.context || null,
      cost: status.cost || null,
      tokens: status.tokens || null,
      percentage: status.percentage || null,
      version: status.version || null,
      sessionId: status.sessionId || null,
      ...(lastActivityAt ? { lastActivityAt } : {}),
    };
    // Send only a change (W1-E). The idle timer fires after every pause in the output, and a terminal
    // that prints a short line now and then sent the same idle payload each time: a frame to every
    // open page, and a store write and a render there, for nothing new.
    const key = JSON.stringify(event);
    if (this.lastSent.get(terminalId) === key) return;
    this.lastSent.set(terminalId, key);
    this.broadcaster.broadcast(event);
  }
}
