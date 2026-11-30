import { useEffect, useRef } from 'react';
import { useAnalyticsFeed } from '../../stores/analytics';

/*
 * The one fetch rule of the Analytics views (Overview, Usage, Threads, and the shell).
 *
 * The daemon bumps the revision of the analytics feed each time a turn closes (stores/analytics.ts
 * folds a burst into one bump each 250 ms), and an open view follows the work: it asks again on a
 * bump. The daemon answers its analytics requests one at a time. A view that asked again on each
 * bump, while its last request was still in flight, piled its requests up there.
 *
 * The rule:
 *   - A change of `key` (the filters, as one text) fetches at once. The answer of an older fetch
 *     is then ignored: it is not the answer for the filters on screen.
 *   - A bump of the revision fetches again when no fetch for the key is in flight.
 *   - A bump while a fetch for the key is in flight starts nothing. When that fetch ends (with an
 *     answer or with an error), ONE more fetch runs, for all the bumps that came meanwhile.
 *   - `key` null: no fetch.
 * An answer that arrives after the view is gone is ignored.
 *
 * `load` makes the request for the filters of the newest render. `done` and `failed` are the
 * handlers of the newest render also: they do not need to be stable.
 */
export function useAnalyticsFetch<T>(
  key: string | null,
  load: () => Promise<T>,
  done: (data: T) => void,
  failed: (error: unknown) => void,
): void {
  const rev = useAnalyticsFeed((s) => s.rev);
  const latest = useRef({ load, done, failed });
  latest.current = { load, done, failed };
  /** `run`: the number of the newest fetch. `busy`: that fetch is in flight. `again`: a bump came while it was. */
  const state = useRef({ key: null as string | null, run: 0, busy: false, again: false });

  useEffect(() => {
    const s = state.current;
    if (key === null) {
      // No fetch for no key: an answer that is in flight is of no key on screen.
      s.key = null; s.run += 1; s.busy = false; s.again = false;
      return;
    }
    if (s.key === key && s.busy) { s.again = true; return; }
    s.key = key;
    const start = (): void => {
      const run = ++s.run;
      s.busy = true;
      s.again = false;
      const end = (apply: () => void): void => {
        if (run !== s.run) return;   // a newer fetch started (new filters), or the view is gone
        s.busy = false;
        apply();
        if (s.again) start();
      };
      latest.current.load().then(
        (data) => end(() => latest.current.done(data)),
        (error: unknown) => end(() => latest.current.failed(error)),
      );
    };
    start();
  }, [key, rev]);

  // The view is gone: each later answer is ignored, and a new mount starts again.
  useEffect(() => () => {
    const s = state.current;
    s.key = null; s.run += 1; s.busy = false; s.again = false;
  }, []);
}
