// packages/core/src/limits/service.ts
// Parks a thread that stopped on an agent CLI usage limit and wakes it after the reset.
import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import { limitName, pauseLabel, type LimitKind, type UsageLimit } from './detect.js';

/** The park key of Endless Chat's own turn: Chat has no thread row, so it wakes through `deps.chat`. */
export const CHAT_ID = 'endless-chat';

/** Weekly windows, including the per-model ones, use the long fallback. */
const isWeeklyKind = (k: LimitKind): boolean => k === 'weekly' || k === 'fable' || k === 'opus' || k === 'sonnet';

/** Chat's manager also runs its compaction processes. Only a Chat turn (not a compaction) may park or clear Chat. */
export const isChatTurnId = (id: string): boolean => id.startsWith('endless-turn-');

/** The message a parked thread gets when its limit has reset. */
export const RESUME_TEXT = 'Your usage limit has reset. Continue where you left off.';
/** The message a paused thread gets after an account switch moved it (plan 2026-12-21, 2.8): its limit did not reset. */
export const MOVE_RESUME_TEXT = 'Dispatch moved this thread to another account after a usage limit. Continue where you left off.';

/** The phase of a thread in an account move (2.8.2). `switching`: before the kill until `reassign`. `resuming`: until the first wake try. */
export type MovePhase = 'switching' | 'resuming';
/** What an account switch did to a paused thread (2.8.4). */
export type AccountSwitchOutcome = 'moved' | 'notRunning' | 'newConversation' | 'unchanged';
/**
 * What `beginMove` did, for `releaseMove`. `set`: it marked the thread. `resumed`: it took an earlier move's
 * `resuming` mark back to `switching` (a second switch before the first wake). `kept`: a switch in flight holds the
 * mark. False: no paused row.
 */
export type MoveMark = 'set' | 'resumed' | 'kept' | false;

const MIN = 60_000;
const DEFAULTS = {
  /** Extra wait after the reset, so the first request is not early. */
  bufferMs: 90_000,
  /** Gap between two wakes of one provider (many threads hit the limit together). */
  staggerMs: 20_000,
  /** Wakes with no finished turn in between before giving up. */
  maxAttempts: 5,
  /** Retry delay when the CLI gave no readable reset time. */
  fallbackSessionMs: 30 * MIN,
  fallbackWeeklyMs: 6 * 60 * MIN,
  /** Retry delay after a wake that could not be sent. */
  sendRetryMs: 5 * MIN,
  tickMs: 30_000,
  /**
   * How long the chain of a woken thread is remembered after a turn-complete signal cleared it. A CLI
   * thread reports the end of a resumed turn that hit the limit again the same way as a good one; its
   * banner is read a few seconds later (quiet wait, busy retries). A stop inside this window continues
   * the chain instead of starting at zero, so a limit with no reset time cannot retry forever.
   */
  chainKeepMs: 2 * MIN,
  /**
   * The wait before the first wake of a thread an account switch moved (2.8). A CLI thread was just killed and
   * started again, and typing into a TUI that is not ready loses the text. There is no ready signal.
   */
  moveWakeMs: 15_000,
};

export interface UsageLimitDeps {
  db: Database.Database;
  /** Show the thread as paused (the dormant state, with this label). */
  markPaused(terminalId: string, label: string): void;
  /** Send the resume message. Throws when it cannot be delivered. */
  wake(terminalId: string, text: string): void | 'pty' | 'structured';
  /** One line for Chat. `deliver` also wakes Chat to read it. */
  note(terminalId: string, text: string, opts: { deliver: boolean }): void;
  /** How to wake Chat's own paused turn (park key CHAT_ID), with the line it logs. Without it a Chat park is dropped. */
  chat?: { isBusy(): boolean; wake(text: string): boolean };
  /** The name of an account for a label and a note ("Personal Ultra"). Default: the id. */
  accountLabel?: (provider: string, accountId: string) => string | null;
  /** The thread is paused no more and will not be woken: back to idle, with no notice (StatusService.clearPaused). */
  clearPaused?: (terminalId: string) => void;
  /** The resume was sent: the thread's pause label (`config.scheduledWake`) is over. */
  wakeSent?: (terminalId: string) => void;
  now?: () => number;
  /** The zone the pause label is shown in. Default: this machine. */
  zone?: string;
  options?: Partial<typeof DEFAULTS>;
}

export class UsageLimitService {
  private readonly o: typeof DEFAULTS;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private lastWake = new Map<string, number>();
  private cleared = new Map<string, { attempts: number; parked_at: number; at: number }>();
  /** Threads whose last wake went through the terminal (typed into the CLI), not a chat stream. Only those keep a retry chain. */
  private wokeViaTerminal = new Set<string>();
  /** Threads in an account move (2.8.2), in memory. */
  private moving = new Map<string, MovePhase>();
  private touchListeners: ((terminalId: string) => void)[] = [];
  private changeListeners: (() => void)[] = [];

  /** Told whenever the set of paused threads may have changed (a park row written or removed). The usage gauge (#127) rebuilds its banner from it. */
  addChangeListener(fn: () => void): void { this.changeListeners.push(fn); }
  private changed(): void {
    for (const fn of this.changeListeners) this.safe(fn);
  }

  /** Told after the service wakes a thread (the CLI watcher forgets the banner it reported, so a repeat stop is seen). The park row and its attempt count stay. */
  addWakeListener(fn: (terminalId: string) => void): void { this.wakeListeners.push(fn); }
  private wakeListeners: ((terminalId: string) => void)[] = [];

  /** Told whenever the owner messages or stops a thread (the CLI watcher drops pending detection). */
  addTouchListener(fn: (terminalId: string) => void): void { this.touchListeners.push(fn); }
  private touched(terminalId: string): void {
    for (const fn of this.touchListeners) this.safe(() => fn(terminalId));
  }

  constructor(private readonly d: UsageLimitDeps) {
    this.o = { ...DEFAULTS, ...d.options };
    this.now = d.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.tick(); } catch (err) { console.warn('[usage-limit] tick failed:', err); } }, this.o.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private threadName(terminalId: string): string {
    if (terminalId === CHAT_ID) return 'Chat';
    return terminalsDb.getById(this.d.db, terminalId)?.label || terminalId;
  }

  /**
   * The thread stopped on a usage limit. Stores it with the account its process ran on (null: none), labels it, and
   * (first stop of a chain) tells Chat. Ignored during an account move (2.8.2): a late event of the killed process, or
   * the old banner the restarted TUI repaints, is not a stop on the new account.
   */
  park(terminalId: string, provider: string, limit: UsageLimit, accountId: string | null = null): void {
    if (this.moving.has(terminalId)) {
      console.log(`[usage-limit] a stop of ${terminalId} during its account move was ignored`);
      return;
    }
    const now = this.now();
    const prior = parksDb.get(this.d.db, terminalId) ?? this.takeCleared(terminalId, now);
    const attempts = prior?.attempts ?? 0;
    const parsed = limit.resetsAt !== null;
    const fallbackMs = isWeeklyKind(limit.kind) ? this.o.fallbackWeeklyMs : this.o.fallbackSessionMs;
    const wakeAt = parsed ? Math.max(limit.resetsAt!, now) + this.o.bufferMs : now + fallbackMs;
    const capped = attempts >= this.o.maxAttempts;
    parksDb.upsert(this.d.db, {
      terminal_id: terminalId, provider, kind: limit.kind, resets_at: limit.resetsAt, wake_at: wakeAt,
      message: limit.message.slice(0, 1000), parsed: parsed ? 1 : 0, attempts,
      state: capped ? 'capped' : 'parked', parked_at: prior?.parked_at ?? now, detected_at: now, account_id: accountId,
    }, now);
    this.changed();
    const label = pauseLabel(limit.kind, limit.resetsAt, now, this.d.zone, fallbackMs);
    if (capped) {
      this.safe(() => this.d.markPaused(terminalId, `Stopped: ${limitName(limit.kind)}, auto-resume gave up after ${attempts} tries`));
      if (prior?.state === 'capped') return;
      // Never deliver it to Chat when Chat is the one stopped: the note would hit the limit again and loop.
      this.d.note(terminalId, `[${this.threadName(terminalId)}] still hits the ${limitName(limit.kind)} after ${attempts} automatic resumes. It stays stopped. Send it a message to continue.`, { deliver: terminalId !== CHAT_ID });
      return;
    }
    this.safe(() => this.d.markPaused(terminalId, label));
    if (!prior) {
      const tail = parsed ? ' It resumes by itself.' : ` The reset time could not be read, so it retries in ${fallbackMs / MIN >= 120 ? `${fallbackMs / MIN / 60} hours` : `${fallbackMs / MIN} minutes`}.`;
      this.d.note(terminalId, `[${this.threadName(terminalId)}] ${label}.${tail}`, { deliver: false });
    }
  }

  /** The chain of a woken thread whose row a turn-complete signal just cleared, if it is still inside the keep window. Used once. */
  private takeCleared(terminalId: string, now: number): { attempts: number; parked_at: number; state: 'woken' } | null {
    const c = this.cleared.get(terminalId);
    this.cleared.delete(terminalId);
    return c && now - c.at <= this.o.chainKeepMs ? { attempts: c.attempts, parked_at: c.parked_at, state: 'woken' } : null;
  }

  /** Wake every parked thread whose time has come, at most one per provider per stagger gap. */
  tick(): void {
    if (this.wakeDue(this.now())) this.changed();
  }

  private wakeDue(now: number): boolean {
    let changed = false;
    for (const row of parksDb.listDue(this.d.db, now)) {
      // First: a row a switch is about to move is neither woken (it would start the old account) nor removed under it.
      if (this.moving.get(row.terminal_id) === 'switching') continue;
      const isChat = row.terminal_id === CHAT_ID;
      const t = isChat ? null : terminalsDb.getById(this.d.db, row.terminal_id);
      const gone = isChat ? !this.d.chat || this.d.chat.isBusy() : !t || !!t.archived_at || t.status === 'working';
      if (gone) { if (this.dropRow(row.terminal_id)) changed = true; continue; }
      const name = isChat ? 'Chat' : (t!.label || row.terminal_id);
      // One wake per account per gap: two accounts' threads do not wait on each other.
      const lane = `${row.provider}|${row.account_id ?? ''}`;
      const last = this.lastWake.get(lane);
      if (last !== undefined && now - last < this.o.staggerMs) continue;
      this.lastWake.set(lane, now);
      const attempts = row.attempts + 1;
      const moved = row.moved_at !== null;
      // The first wake try ends the move, sent or not: a failed send is retried as today, with no mark.
      if (moved) this.moving.delete(row.terminal_id);
      const text = moved ? MOVE_RESUME_TEXT : RESUME_TEXT;
      try {
        if (isChat) { if (!this.d.chat!.wake(text)) throw new Error('Chat is busy'); } else if (this.d.wake(row.terminal_id, text) === 'pty') this.wokeViaTerminal.add(row.terminal_id); else this.wokeViaTerminal.delete(row.terminal_id);
        parksDb.setState(this.d.db, row.terminal_id, 'woken', attempts, row.wake_at, now);
        changed = true;
        if (!isChat) this.safe(() => this.d.wakeSent?.(row.terminal_id));
        for (const fn of this.wakeListeners) this.safe(() => fn(row.terminal_id));
        const why = moved ? `on ${this.accountName(row.provider, row.account_id) ?? 'its new account'} after the move` : `after the ${limitName(row.kind)}`;
        this.d.note(row.terminal_id, `[${name}] resumed ${why} (attempt ${attempts} of ${this.o.maxAttempts}).`, { deliver: false });
      } catch (err) {
        console.warn(`[usage-limit] could not wake ${row.terminal_id}:`, err instanceof Error ? err.message : err);
        if (attempts >= this.o.maxAttempts) {
          // The last try failed to send: that is not the limit, so a row with no read reset is taken as over (the chip may leave red; the banner still lists it).
          parksDb.markLimitOver(this.d.db, row.terminal_id, now);
          parksDb.setState(this.d.db, row.terminal_id, 'capped', attempts, row.wake_at, now);
          changed = true;
          this.safe(() => this.d.markPaused(row.terminal_id, `Stopped: ${limitName(row.kind)}, auto-resume gave up after ${attempts} tries`));
          this.d.note(row.terminal_id, `[${name}] could not be resumed after ${attempts} tries. It stays stopped. Send it a message to continue.`, { deliver: true });
        } else {
          parksDb.setState(this.d.db, row.terminal_id, 'parked', attempts, now + this.o.sendRetryMs, now);
          changed = true; // the retry time moved, and the chip reads it as the end of the pause
        }
      }
    }
    return changed;
  }

  /** The owner sent the thread a message or typed in it: they took over, so no auto-resume. Ends a move too. */
  onUserMessage(terminalId: string): void { this.cleared.delete(terminalId); this.removePark(terminalId); this.touched(terminalId); }
  /** The thread was stopped, archived or deleted. Ends a move too. */
  onStopped(terminalId: string): void { this.cleared.delete(terminalId); this.removePark(terminalId); this.touched(terminalId); }
  /** A turn ended in a failure: a resumed thread is done with its chain; a waiting one stays parked. Ignored during a move. */
  onTurnEnded(terminalId: string): void {
    if (this.moving.has(terminalId)) return;
    const row = parksDb.get(this.d.db, terminalId);
    if (row && row.state === 'woken') { this.rememberChain(row); this.removePark(terminalId); }
  }
  /** A turn finished normally: the thread moved on, so any pause (woken, waiting or capped) is over. Ignored during a move. */
  onTurnSettled(terminalId: string): void {
    if (this.moving.has(terminalId)) return;
    const row = parksDb.get(this.d.db, terminalId);
    if (row && row.state === 'woken') this.rememberChain(row);
    this.removePark(terminalId);
  }

  /**
   * Remember the chain of a woken row that a turn-complete signal is about to clear, for a terminal
   * thread only: its signal cannot tell a good turn from one that hit the limit again, and the banner
   * is read a few seconds later. A chat thread reports the limit itself (the row is kept, nothing is
   * cleared), so for it a finished turn is a finished turn and a new limit starts at zero.
   */
  private rememberChain(row: parksDb.ParkRow): void {
    if (!this.wokeViaTerminal.has(row.terminal_id)) return;
    this.cleared.set(row.terminal_id, { attempts: row.attempts, parked_at: row.parked_at, at: this.now() });
  }

  private removePark(terminalId: string): void { if (this.dropRow(terminalId)) this.changed(); }

  /** The one removal of a row (2.8.2): every site goes through it, so none leaves a move mark behind. True when a row went. */
  private dropRow(terminalId: string): boolean {
    this.wokeViaTerminal.delete(terminalId);
    this.moving.delete(terminalId);
    return parksDb.remove(this.d.db, terminalId);
  }

  // --- the account move (plan 2026-12-21, 2.8, N43 A) ------------------------------------------

  /** The phase of a thread in an account move, or undefined. */
  movePhase(terminalId: string): MovePhase | undefined { return this.moving.get(terminalId); }

  /**
   * An account switch is about to kill the thread's process (2.8.4 step 1). With a paused row (`parked` or `capped`),
   * marks it `switching`, so no wake, park, settle or turn end acts on it until `reassign`. A `resuming` mark (an
   * earlier move whose wake is still ahead) goes back to `switching` too: the tick skips only `switching`, and a wake
   * sent during this kill would start the old account (review of PR #245). A `switching` mark is kept.
   */
  beginMove(terminalId: string): MoveMark {
    const row = parksDb.get(this.d.db, terminalId);
    if (!row || (row.state !== 'parked' && row.state !== 'capped')) return false;
    const phase = this.moving.get(terminalId);
    if (phase === 'switching') return 'kept';
    this.moving.set(terminalId, 'switching');
    return phase === 'resuming' ? 'resumed' : 'set';
  }

  /**
   * A move that failed or did nothing (2.8.2 item 4). A mark this switch set goes, so later settles act on the thread
   * again. A `resuming` mark it took is given back: the earlier move's wake is still owed.
   */
  releaseMove(terminalId: string, mark: MoveMark = 'set'): void {
    if (this.moving.get(terminalId) !== 'switching') return;
    if (mark === 'resumed') this.moving.set(terminalId, 'resuming');
    else if (mark === 'set') this.moving.delete(terminalId);
  }

  /** The thread has a paused row on an account, not `accountId` and not none: an earlier switch pinned it and then failed (2.8.4 step 2). */
  pausedOnOther(terminalId: string, accountId: string): boolean {
    const row = parksDb.get(this.d.db, terminalId);
    return !!row && (row.state === 'parked' || row.state === 'capped') && row.account_id !== null && row.account_id !== accountId;
  }

  /**
   * The thread now runs on `accountId` (the account of its process, never the one asked for): its pause on the old
   * account ends and it resumes on the new one through the usual wake (2.8). `undefined` is "not known": nothing moves.
   * False when nothing moved: no paused row, a row on that account already, or a null account on a row with none.
   */
  reassign(terminalId: string, accountId: string | null | undefined, opts: { wakeInMs?: number } = {}): boolean {
    if (accountId === undefined) return false;
    const now = this.now();
    if (!parksDb.reassign(this.d.db, terminalId, accountId, now + (opts.wakeInMs ?? this.o.moveWakeMs), now)) return false;
    this.moving.set(terminalId, 'resuming');
    this.cleared.delete(terminalId);
    this.wokeViaTerminal.delete(terminalId);
    const row = parksDb.get(this.d.db, terminalId);
    this.safe(() => this.d.markPaused(terminalId, this.resumingLabel(row?.provider ?? '', accountId)));
    this.changed();
    return true;
  }

  /**
   * A switch ended the pause with no wake: the row goes, the thread shows as waiting with no notice, and the owner
   * goes on. Two cases. A paused CLI thread whose process was not running (2.8.4 step 5): a wake into no process
   * throws. A switch that started a new conversation (Codex, Antigravity): "continue where you left off" means
   * nothing to it (2.9.2, review of PR #245).
   */
  endPause(terminalId: string): boolean {
    const removed = this.dropRow(terminalId);
    if (removed) {
      this.safe(() => this.d.clearPaused?.(terminalId));
      this.changed();
    }
    return removed;
  }

  /** The label of a thread in its `resuming` phase: "Resuming on Personal Ultra", or "Resuming" with no account. */
  resumingLabel(provider: string, accountId: string | null): string {
    const name = accountId === null ? null : this.accountName(provider, accountId);
    return name ? `Resuming on ${name}` : 'Resuming';
  }

  /** The label `markPaused` should show for a thread now, when it is in its `resuming` phase; else null. */
  resumingLabelOf(terminalId: string): string | null {
    if (this.moving.get(terminalId) !== 'resuming') return null;
    const row = parksDb.get(this.d.db, terminalId);
    return row ? this.resumingLabel(row.provider, row.account_id) : null;
  }

  private accountName(provider: string, accountId: string | null): string | null {
    if (accountId === null) return null;
    let name: string | null = null;
    try { name = this.d.accountLabel?.(provider, accountId) ?? null; } catch { /* the id below */ }
    return name || accountId;
  }

  /**
   * At boot: the status of every thread was reset, so show the parked ones as paused again (a resuming one as
   * "Resuming on ..."). A stopped (capped) row of an archived or missing thread is dropped too. A row that an older
   * daemon stopped again after a move (it kept `moved_at`) is a pause again.
   */
  restore(): void {
    const now = this.now();
    try { parksDb.clearStaleMoves(this.d.db); } catch (err) { console.warn('[usage-limit] could not clear stale moves:', err); }
    for (const row of parksDb.listPaused(this.d.db)) {
      if (row.terminal_id === CHAT_ID) { if (!this.d.chat) this.removePark(CHAT_ID); continue; }
      const t = terminalsDb.getById(this.d.db, row.terminal_id);
      if (!t || t.archived_at) { this.removePark(row.terminal_id); continue; }
      if (row.state === 'capped') continue;
      if (row.moved_at !== null) {
        // The move survives the restart: its first wake is still ahead, so a repaint or a late stop is still ignored.
        this.moving.set(row.terminal_id, 'resuming');
        this.safe(() => this.d.markPaused(row.terminal_id, this.resumingLabel(row.provider, row.account_id)));
        continue;
      }
      const fallback = isWeeklyKind(row.kind) ? this.o.fallbackWeeklyMs : this.o.fallbackSessionMs;
      this.safe(() => this.d.markPaused(row.terminal_id, pauseLabel(row.kind, row.resets_at, now, this.d.zone, fallback)));
    }
  }

  private safe(fn: () => void): void {
    try { fn(); } catch (err) { console.warn('[usage-limit] a callback failed:', err); }
  }
}
