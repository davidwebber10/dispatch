/**
 * The limits of the notifications that a thread or a plugin can cause (review B2): an Inbox notification is
 * limited to 12 in a rolling hour for one source (the thread or the plugin that wrote the item), and one
 * daemon-wide limit covers `notify` notices and Inbox notifications together: 60 in a rolling hour. The
 * per-thread limit of `notify` (6 in an hour, the Contract) stays in `thread-notify.ts`.
 *
 * Pure and in memory (a restart starts again), with an injectable clock. No timer: old times go when a call
 * looks at them. When a limit dropped something in an hour, one log line gives the count (never a source or a
 * text); the line is written by the first call after that hour ends.
 */
export const INBOX_SOURCE_LIMIT = 12;
export const DAEMON_NOTICE_LIMIT = 60;
export const NOTICE_WINDOW_MS = 3_600_000;
/** Past this many sources, a call forgets the sources that have no time left in the window. */
const SOURCES_SWEEP_AT = 200;

export interface NoticeLimits {
  /** An Inbox notification from `source`. True: send it (it is counted). False: over a limit, drop it. */
  allowInbox(source: string): boolean;
  /** A `notify` notice that passed its per-thread limit. True: send it (it is counted). False: over the daemon-wide limit. */
  allowNotice(): boolean;
}

export function createNoticeLimits(opts: { now?: () => number; log?: (line: string) => void } = {}): NoticeLimits {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.warn(line));
  let all: number[] = [];
  const bySource = new Map<string, number[]>();
  let hour = -1;
  let dropped = 0;

  const recent = (times: number[], at: number) => times.filter((x) => at - x < NOTICE_WINDOW_MS);

  /** The clock of this call: writes the line of an hour that ended with drops in it. */
  function tick(): number {
    const at = now();
    const h = Math.floor(at / NOTICE_WINDOW_MS);
    if (h !== hour) {
      if (dropped > 0) log(`[push] notification limits dropped ${dropped} notification${dropped === 1 ? '' : 's'} in the hour from ${new Date(hour * NOTICE_WINDOW_MS).toISOString()}`);
      hour = h;
      dropped = 0;
    }
    all = recent(all, at);
    return at;
  }

  function drop(): false { dropped++; return false; }

  return {
    allowInbox(source) {
      const at = tick();
      if (bySource.size > SOURCES_SWEEP_AT) for (const [s, t] of bySource) if (!recent(t, at).length) bySource.delete(s);
      const mine = recent(bySource.get(source) ?? [], at);
      if (mine.length) bySource.set(source, mine); else bySource.delete(source);
      if (mine.length >= INBOX_SOURCE_LIMIT || all.length >= DAEMON_NOTICE_LIMIT) return drop();
      mine.push(at);
      bySource.set(source, mine);
      all.push(at);
      return true;
    },
    allowNotice() {
      const at = tick();
      if (all.length >= DAEMON_NOTICE_LIMIT) return drop();
      all.push(at);
      return true;
    },
  };
}
