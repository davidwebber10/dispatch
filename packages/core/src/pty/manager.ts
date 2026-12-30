import * as pty from 'node-pty';
import { RingBuffer, type ReplaySize } from './buffer.js';
import { EventEmitter } from 'events';
import { childEnv as daemonChildEnv } from '../platform/inherited-env.js';
import { KILL_GRACE_MS } from '../platform/kill-grace.js';

interface ManagedPty {
  process: pty.IPty;
  buffer: RingBuffer;
  exited: boolean; // set by the exit handler; stops the late SIGKILL from reaching a reused pid
  resizeGen: number; // bumped on every client resize — lets nudgeRepaint skip its restore when a real resize interleaves
  repaintUntil: number; // epoch ms until which the app is still answering a size change (a resize or a nudge)
  /** The viewer (a client id from the terminal socket) that set the current size; null when no viewer owns it. */
  owner: string | null;
}

/** What the 'size' event carries: the pty's size and the viewer that owns it (see ws/terminal.ts). */
export interface PtySizeState { cols: number; rows: number; owner: string | null }

/** How long a nudge holds its one row less, and how long an app gets to answer a size change before the next nudge. */
const NUDGE_MS = 150;

export class PTYManager extends EventEmitter {
  private ptys = new Map<string, ManagedPty>();
  /** Epoch ms of each live PTY's last output (see lastOutputAt). An entry ends with its PTY. */
  private lastOutput = new Map<string, number>();
  /** How long a killed process gets to end after the hang-up before it is killed outright. */
  killGraceMs = KILL_GRACE_MS;

  constructor(private defaultEnv: Record<string, string> = {}) {
    super();
  }

  setDefaultEnv(defaultEnv: Record<string, string>): void {
    this.defaultEnv = defaultEnv;
  }

  /** `envDefaults`: the lowest layer. One that the daemon's own environment has a value for is left out; the shared environment and `env` win over it. */
  spawn(sessionId: string, command: string, args: string[], workDir: string, env?: Record<string, string>, envDefaults?: Record<string, string>): number {
    if (this.ptys.has(sessionId)) {
      throw new Error(`PTY already exists for session ${sessionId}`);
    }

    const defaults = Object.fromEntries(Object.entries(envDefaults ?? {}).filter(([k]) => !process.env[k]));
    const childEnv: Record<string, string> = daemonChildEnv(defaults, this.defaultEnv, env, {
      TERM: 'xterm-256color',
      COLORTERM: env?.COLORTERM || this.defaultEnv.COLORTERM || process.env.COLORTERM || 'truecolor',
    });

    delete childEnv.NO_COLOR;

    const proc = pty.spawn(command, args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 40,
      cwd: workDir,
      env: childEnv,
    });

    const buffer = new RingBuffer();
    buffer.markSize(proc.cols, proc.rows);
    const managed: ManagedPty = { process: proc, buffer, exited: false, resizeGen: 0, repaintUntil: 0, owner: null };
    this.ptys.set(sessionId, managed);

    proc.onData((data: string) => {
      buffer.write(data);
      if (this.ptys.get(sessionId) === managed) this.lastOutput.set(sessionId, Date.now());
      this.emit('data', sessionId, data);
    });

    proc.onExit(({ exitCode }) => {
      managed.exited = true;
      // A process that was killed and replaced under the same id (a restart) can end late: its grace timer
      // may be what ends it. It must not evict, or report an exit for, the replacement.
      const current = this.ptys.get(sessionId);
      if (current && current !== managed) return;
      this.ptys.delete(sessionId);
      this.lastOutput.delete(sessionId);
      this.emit('exit', sessionId, exitCode, proc.pid); // the pid lets a key revoke only this process's handle
    });

    return proc.pid;
  }

  /**
   * Share a thread live: the owner's typing waits while a shared viewer's turn runs (share/service.ts
   * holdPtyInput). True = held; `write` types it later. `source`: who sent a message the daemon types in
   * (a coordinator, a wake, a watch, the usage-limit resume); absent for the owner's own keys.
   */
  inputHold?: (sessionId: string, data: string, write: () => void, source?: string) => boolean;

  write(sessionId: string, data: string, source?: string): void {
    const managed = this.ptys.get(sessionId);
    if (!managed) return;
    if (this.inputHold?.(sessionId, data, () => this.ptys.get(sessionId)?.process.write(data), source)) return;
    managed.process.write(data);
  }

  /**
   * Every size change of the process goes through here, nudgeRepaint's wiggle too: the ring notes the size its
   * bytes are drawn at, and 'grid' (id, {cols, rows}) tells the viewers, so that a terminal always has as many
   * rows as the output it shows was drawn for (see RingBuffer.sizes).
   */
  private setGrid(sessionId: string, managed: ManagedPty, cols: number, rows: number): void {
    managed.process.resize(cols, rows);
    managed.buffer.markSize(cols, rows);
    this.emit('grid', sessionId, { cols, rows });
  }

  /**
   * `owner` is the viewer that set this size (a client id); a resize without one (an older client, a
   * server-side caller) leaves the size with no owner. Every resize emits 'size' (id, PtySizeState),
   * which the terminal sockets pass on to their viewers. nudgeRepaint's wiggle does not.
   */
  resize(sessionId: string, cols: number, rows: number, owner: string | null = null): void {
    const managed = this.ptys.get(sessionId);
    if (!managed) return;
    // A width change makes every retained byte unreplayable — output wraps (and TUIs
    // position their cursor) for the width it was written at, so replaying it into a
    // different-width viewer renders as shredded columns. Evict it; the SIGWINCH this
    // resize delivers makes the TUI repaint the current screen at the new width, and
    // that repaint is the first thing the next replay serves. Rows-only changes
    // (mobile keyboard, nudgeRepaint's wiggle) don't rewrap and keep the scrollback.
    if (cols !== managed.process.cols) managed.buffer.trimToNow();
    managed.resizeGen++;
    if (cols !== managed.process.cols || rows !== managed.process.rows) managed.repaintUntil = Date.now() + NUDGE_MS;
    this.setGrid(sessionId, managed, cols, rows);
    this.emit('resize', sessionId, cols, rows); // a shared CLI thread's viewers follow the size (share/service.ts)
    managed.owner = owner;
    this.emit('size', sessionId, { cols, rows, owner } satisfies PtySizeState);
  }

  /** Give the current size to another viewer without a resize (a claim at the size the pty already has). */
  setSizeOwner(sessionId: string, owner: string | null): void {
    const managed = this.ptys.get(sessionId);
    if (!managed || managed.owner === owner) return;
    managed.owner = owner;
    this.emit('size', sessionId, { cols: managed.process.cols, rows: managed.process.rows, owner } satisfies PtySizeState);
  }

  /** The viewer that owns the current size, or null (no owner, or no live pty). */
  getSizeOwner(sessionId: string): string | null {
    return this.ptys.get(sessionId)?.owner ?? null;
  }

  getSize(sessionId: string): { cols: number; rows: number } | null {
    const managed = this.ptys.get(sessionId);
    if (!managed) return null;
    return { cols: managed.process.cols, rows: managed.process.rows };
  }

  /**
   * Force the process to repaint its whole screen by delivering a SIGWINCH
   * (one row less, then restore). Never one row MORE: the app then draws one row
   * more than the viewer has, and every nudge leaves a copy of a line in the
   * viewer's scrollback (the phone's "ghost lines", 2026-12-30). Needed after an incomplete scrollback replay:
   * diff-painting TUIs (codex/ratatui) only redraw changed cells, so a viewer
   * attaching mid-stream sees a mostly blank screen until a real size change.
   * The restore is skipped when a client resize lands mid-wiggle — that resize
   * is itself a size change, so it triggers the repaint AND sets the right size.
   *
   * Nothing to do while the app still answers a size change: its repaint is on the way. A nudge on top of a
   * fresh resize (every attach at a new height) told the viewers one row less while the frame for the full
   * height was still coming, one more ghost line per open; a nudge on top of a nudge kept the row for good.
   */
  nudgeRepaint(sessionId: string): void {
    const managed = this.ptys.get(sessionId);
    if (!managed || Date.now() < managed.repaintUntil) return;
    managed.repaintUntil = Date.now() + 2 * NUDGE_MS; // the restore below is answered too
    const { cols, rows } = managed.process;
    const gen = managed.resizeGen;
    try { this.setGrid(sessionId, managed, cols, rows > 1 ? rows - 1 : rows + 1); } catch { return; }
    setTimeout(() => {
      const still = this.ptys.get(sessionId);
      if (still !== managed || managed.resizeGen !== gen) return;
      try { this.setGrid(sessionId, managed, cols, rows); } catch { /* process gone */ }
    }, NUDGE_MS);
  }

  kill(sessionId: string): void {
    const managed = this.ptys.get(sessionId);
    if (!managed) return;
    managed.process.kill();
    this.ptys.delete(sessionId);
    this.lastOutput.delete(sessionId);
    // A CLI (or a shell) that ignores the hang-up must not outlive its thread: kill it outright
    // after the grace period. Its own background children are not touched.
    if (process.platform === 'win32') return;
    const timer = setTimeout(() => {
      if (managed.exited) return;
      try { managed.process.kill('SIGKILL'); } catch { /* already gone */ }
    }, this.killGraceMs);
    timer.unref();
  }

  getBuffer(sessionId: string, maxBytes?: number): string {
    return this.ptys.get(sessionId)?.buffer.getContents(maxBytes) ?? '';
  }

  /** Whether getBuffer(sessionId, maxBytes) covers the process's full output history. */
  isReplayComplete(sessionId: string, maxBytes?: number): boolean {
    return this.ptys.get(sessionId)?.buffer.isReplayComplete(maxBytes) ?? true;
  }

  /**
   * The terminal's current scrollback size in bytes — the ring's retained (capped)
   * size, i.e. what a full (uncapped) getBuffer() replay would return right now, not
   * the lifetime total of everything the process has ever written. 0 for an unknown
   * (never spawned, or already exited/reaped) terminal id.
   */
  getBufferSize(sessionId: string): number {
    return this.ptys.get(sessionId)?.buffer.size() ?? 0;
  }

  /**
   * getBuffer() plus the absolute position of the replay's first real byte, for
   * clients that speak the scrollback-offset protocol (`meta=1`). A slice that
   * does not start at byte 0 is line/escape-aligned and carries a state preamble;
   * a slice that starts at 0 is exactly what getBuffer() returns.
   */
  getBufferSlice(sessionId: string, maxBytes?: number): { data: string; startOffset: number; sizes: ReplaySize[] } {
    return this.ptys.get(sessionId)?.buffer.getSlice(maxBytes) ?? { data: '', startOffset: 0, sizes: [] };
  }

  /**
   * Where the terminal's retained scrollback sits in the process's lifetime output:
   * `startOffset` is the absolute position of the ring's first retained byte,
   * `totalWritten` is every byte the process has ever written (monotonic). Zeros
   * for an unknown (never spawned, or already exited/reaped) terminal id.
   */
  getBufferOffsets(sessionId: string): { startOffset: number; totalWritten: number } {
    const buffer = this.ptys.get(sessionId)?.buffer;
    return { startOffset: buffer?.startOffset() ?? 0, totalWritten: buffer?.totalWritten() ?? 0 };
  }

  getLastActivity(sessionId: string): Date | null {
    return this.ptys.get(sessionId)?.buffer.lastWriteAt ?? null;
  }

  /**
   * Epoch ms of the last output of a live PTY, or undefined when the PTY is gone or wrote nothing
   * yet. The stall watchdog reads it (runtime/stall-watchdog.ts).
   */
  lastOutputAt(sessionId: string): number | undefined {
    return this.lastOutput.get(sessionId);
  }

  isAlive(sessionId: string): boolean {
    return this.ptys.has(sessionId);
  }

  /** Ids of all currently-live PTYs (terminal ids for modern terminals). */
  liveIds(): string[] {
    return [...this.ptys.keys()];
  }

  killAll(): void {
    for (const [id] of this.ptys) {
      this.kill(id);
    }
  }
}
