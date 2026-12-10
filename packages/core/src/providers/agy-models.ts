// The Antigravity models the installed `agy` CLI offers, for the model menus (New Thread, Settings,
// the Pretty switcher).
//
// Unlike Codex (which writes a local `models_cache.json`), `agy` fetches its account's models live
// via `agy models`. Each output line is `<slug>\t<label>` (or two+ spaces when printed to a TTY).
// Because running `agy models` spawns a short-lived process (~0.5–1s), the source caches a good
// list for 10 minutes (stale-while-revalidate on expiry) and an empty/failed read for 30 seconds,
// deduplicates concurrent fetches, and bounds how long a cold request waits before falling back to
// the static catalog. Sign-in and default-account changes invalidate the cache immediately.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { childEnv } from '../platform/inherited-env.js';
import { resolveBin } from '../setup/detect.js';

const exec = promisify(execFile);

export interface AgyModel {
  label: string;
  model: string;
}

const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g; // eslint-disable-line no-control-regex -- strips terminal escape codes
// Matches `<slug>\t<label>` or `<slug>  +<label>`. Requiring a hyphen in the slug and excluding
// colons prevents status/error lines (`Fetching available models...`, `Error: ...`) from matching.
const ROW_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*-[A-Za-z0-9._-]+)(?:\t+| {2,})(.+)$/;

/** Parse `agy models` stdout into ordered, deduplicated `{ label, model }` entries. */
export function parseAgyModels(stdout: string): AgyModel[] {
  const out: AgyModel[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split('\n')) {
    const clean = raw.replace(ANSI_RE, '');
    // Spinner updates rewrite a line with `\r`; keep only the final segment.
    const last = clean.includes('\r') ? clean.slice(clean.lastIndexOf('\r') + 1) : clean;
    const trimmed = last.trim();
    if (!trimmed) continue;
    const match = ROW_RE.exec(trimmed);
    if (!match) continue;
    const model = match[1];
    const label = match[2].trim();
    if (!label || seen.has(model)) continue;
    seen.add(model);
    out.push({ label, model });
  }
  return out;
}

export interface AgyModelSourceOptions {
  /** Resolves the `agy` binary path. Defaults to `resolveBin('agy')`. */
  resolveBin?: () => Promise<string | null>;
  /** Runs `agy models` under an env and returns stdout. Defaults to `execFile(bin, ['models'])`. */
  run?: (bin: string, env: Record<string, string>) => Promise<string>;
  /** Environments to try in priority order (default account first, then fallbacks). */
  envs?: () => Record<string, string>[];
  /** Clock for TTL checks (test seam). */
  now?: () => number;
  /** How long a non-empty list stays fresh before a background refresh. Default: 10 minutes. */
  ttlMs?: number;
  /** How long an empty/failed read waits before trying again. Default: 30 seconds. */
  failTtlMs?: number;
  /** Maximum time a cold `list()` waits before returning `[]` while the fetch finishes. Default: 3 seconds. */
  waitMs?: number;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_FAIL_TTL_MS = 30_000;
const DEFAULT_WAIT_MS = 3_000;

async function defaultRun(bin: string, env: Record<string, string>): Promise<string> {
  const { stdout } = await exec(bin, ['models'], { timeout: 5000, env });
  return stdout;
}

export class AgyModelSource {
  private readonly getBin: () => Promise<string | null>;
  private readonly run: (bin: string, env: Record<string, string>) => Promise<string>;
  private readonly envs: () => Record<string, string>[];
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly failTtlMs: number;
  private readonly waitMs: number;

  private cache: { at: number; models: AgyModel[] } | null = null;
  private inflight: Promise<AgyModel[]> | null = null;
  private gen = 0;

  constructor(opts: AgyModelSourceOptions = {}) {
    this.getBin = opts.resolveBin ?? (() => resolveBin('agy'));
    this.run = opts.run ?? defaultRun;
    this.envs = opts.envs ?? (() => [childEnv(undefined, { BROWSER: 'true' })]);
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.failTtlMs = opts.failTtlMs ?? DEFAULT_FAIL_TTL_MS;
    this.waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  }

  /** Forget the cached list (e.g. after sign-in or default-account switch). */
  invalidate(): void {
    this.gen += 1;
    this.cache = null;
    this.inflight = null;
  }

  /**
   * Return the live `agy` model list, or `[]` when unavailable so callers fall back to the static
   * catalog. Fresh cache returns immediately; stale non-empty cache returns immediately while
   * refreshing in the background; cold cache awaits up to `waitMs`.
   */
  async list(): Promise<AgyModel[]> {
    const cached = this.cache;
    if (cached) {
      const ttl = cached.models.length > 0 ? this.ttlMs : this.failTtlMs;
      if (this.now() - cached.at < ttl) return cached.models;
      if (cached.models.length > 0) {
        void this.refresh();
        return cached.models;
      }
    }
    const p = this.refresh();
    if (this.waitMs <= 0) return p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<AgyModel[]>((resolve) => {
          timer = setTimeout(() => resolve(this.cache?.models ?? []), this.waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private refresh(): Promise<AgyModel[]> {
    if (this.inflight) return this.inflight;
    const gen = this.gen;
    const p = this.fetchOnce()
      .catch(() => [] as AgyModel[])
      .then((models) => {
        if (this.gen === gen) this.cache = { at: this.now(), models };
        return models;
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  private async fetchOnce(): Promise<AgyModel[]> {
    const bin = await this.getBin();
    if (!bin) return [];
    const candidates = this.envs();
    const list = candidates.length > 0 ? candidates : [childEnv(undefined, { BROWSER: 'true' })];
    for (const env of list) {
      try {
        const stdout = await this.run(bin, env);
        const models = parseAgyModels(stdout);
        if (models.length > 0) return models;
      } catch {
        // Signed-out account or CLI error: try the next candidate env, if any.
      }
    }
    return [];
  }
}
