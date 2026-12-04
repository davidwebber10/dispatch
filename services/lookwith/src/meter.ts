// A room's side of the budget meter (Fable review items 1, 4 and 5). The room counts in memory, writes the counts
// to its storage every `persistEvery` messages, and reports them to the Budget when `flushEvery` messages have
// gathered and when the room closes. There is NO timer and NO alarm here: a pending timer keeps a Durable Object
// awake, and Cloudflare bills that wall-clock time. The first message after a wake asks the Budget for the level,
// so a room that slept through the top level ends on its next wake.
import { ZERO, addUsage, type Level, type Usage } from './budget';

/** About how long Cloudflare keeps an idle Durable Object awake before it hibernates (billed time). */
export const HIBERNATE_AFTER_MS = 10_000;

export interface MeterStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface MeterOptions { persistEvery?: number; flushEvery?: number; now?: () => number }

export class RoomMeter {
  /** The level of the last reply (normal until one comes). */
  level: Level = 'normal';
  private mem: Usage = { ...ZERO };
  private checked = false;
  private activeSince: number | null = null;
  private last = 0;
  private readonly persistEvery: number;
  private readonly flushEvery: number;
  private readonly now: () => number;

  constructor(private readonly storage: MeterStorage, private readonly report: (delta: Usage, final: boolean) => Promise<Level>, o: MeterOptions = {}) {
    this.persistEvery = o.persistEvery ?? 50;
    this.flushEvery = o.flushEvery ?? 1000;
    this.now = o.now ?? Date.now;
  }

  /**
   * Active wall-clock time: a run of events with gaps shorter than the hibernation delay, plus that delay after
   * each run (the idle tail Cloudflare bills before it hibernates). A new meter (a wake) starts a run.
   */
  private touch(): void {
    const t = this.now();
    if (this.activeSince === null) {
      this.activeSince = t;
      this.mem.activeMs += HIBERNATE_AFTER_MS; // the tail of the run before the last hibernation
    } else if (t - this.last > HIBERNATE_AFTER_MS) {
      this.mem.activeMs += this.last - this.activeSince + HIBERNATE_AFTER_MS;
      this.activeSince = t;
    }
    this.last = t;
  }

  /** Move the open run's time so far into the counts. */
  private closeRun(): void {
    if (this.activeSince === null) return;
    const t = this.now();
    const end = t - this.last > HIBERNATE_AFTER_MS ? this.last + HIBERNATE_AFTER_MS : t;
    this.mem.activeMs += Math.max(0, end - this.activeSince);
    this.activeSince = end;
  }

  /** An HTTP request to the room: counted, persisted and reported like a message (Fable H2). */
  async req(): Promise<Level> {
    this.touch();
    this.mem.reqs += 1;
    return this.serial(() => this.counted());
  }
  /** A storage row written (the snapshot). */
  write(): void { this.mem.writes += 1; }

  /** An incoming WebSocket message of `bytes`. Returns the level as known now. */
  async msg(bytes: number): Promise<Level> {
    this.touch();
    this.mem.msgs += 1;
    this.mem.bytes += bytes;
    return this.serial(() => this.counted());
  }

  /**
   * One storage-and-report step at a time (Fable M5): a report is an RPC, the input gate opens while it waits,
   * and a second step that read the same stored counts would report them twice (or delete what the first wrote).
   * The counts in memory grow meanwhile; the next step takes them all.
   */
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => {});
    return run;
  }

  /** Messages and requests: one count for the wake check, the persist and the report. */
  private async counted(): Promise<Level> {
    if (!this.checked) {
      this.checked = true;
      await this.wakeCheck();
    } else if (events(this.mem) >= this.persistEvery) {
      await this.persist(false);
    }
    return this.level;
  }

  /** A socket closed: write the counts in memory to storage (a flush only when enough have gathered). */
  async save(): Promise<void> {
    await this.serial(async () => { if (events(this.mem) || this.mem.writes) await this.persist(false); });
  }

  /** The room ends: everything goes to the Budget. */
  async close(): Promise<Level> {
    await this.serial(() => this.persist(true));
    return this.level;
  }

  private takeMem(): Usage {
    this.closeRun();
    const m = this.mem;
    this.mem = { ...ZERO };
    return m;
  }

  private async wakeCheck(): Promise<void> {
    const m = this.takeMem();
    // A wake: the hibernation before it may have dropped up to persistEvery − 1 counts from memory (no timer
    // persists them). Charge them here, so a room that sleeps often never runs below its real count (Fable M5).
    m.msgs += this.persistEvery - 1;
    try {
      this.level = await this.report(m, false);
    } catch {
      // The Budget did not answer: keep the counts for the next report.
      const stored = (await this.storage.get<Usage>('meter')) ?? { ...ZERO };
      await this.storage.put('meter', addUsage(stored, m));
    }
  }

  private async persist(final: boolean): Promise<void> {
    const m = this.takeMem();
    const total = addUsage((await this.storage.get<Usage>('meter')) ?? { ...ZERO }, m);
    if (final || events(total) >= this.flushEvery) {
      try {
        this.level = await this.report(total, final);
        await this.storage.delete('meter');
        return;
      } catch { /* kept below; the next count tries again */ }
    }
    await this.storage.put('meter', total);
  }
}

const events = (u: Usage): number => u.msgs + u.reqs;

export interface HostLimits { framesPerSecond: number; bytesPerSecond: number; frameMaxBytes: number }

/**
 * The host socket's limits (Fable 5): frame size, frames and bytes per second, counted BEFORE the frame is parsed.
 * Token buckets with one second of burst. In memory: a wake starts full, which is never looser than one second.
 */
export class HostLimiter {
  private frames: number;
  private bytes: number;
  private at: number;
  constructor(private readonly l: HostLimits, private readonly now: () => number = Date.now) {
    this.frames = l.framesPerSecond;
    this.bytes = l.bytesPerSecond;
    this.at = now();
  }
  take(size: number): 'ok' | 'rate' | 'too_big' {
    if (size > this.l.frameMaxBytes) return 'too_big';
    const t = this.now();
    const dt = Math.max(0, t - this.at) / 1000;
    this.at = t;
    this.frames = Math.min(this.l.framesPerSecond, this.frames + dt * this.l.framesPerSecond);
    this.bytes = Math.min(this.l.bytesPerSecond, this.bytes + dt * this.l.bytesPerSecond);
    if (this.frames < 1 || this.bytes < size) return 'rate';
    this.frames -= 1;
    this.bytes -= size;
    return 'ok';
  }
}
