import { describe, it, expect, vi } from 'vitest';
import { AgyModelSource, parseAgyModels } from './agy-models.js';

describe('parseAgyModels', () => {
  it('parses tab-separated `agy models` output in order and deduplicates slugs', () => {
    const out = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-4-neon-high\tDuplicate Neon',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      '',
    ].join('\n');
    expect(parseAgyModels(out)).toEqual([
      { model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { model: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      { model: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    ]);
  });

  it('parses TTY-formatted space-padded lines with spinner carriage returns and ANSI codes', () => {
    const out = '\r\x1b[36m⠋\x1b[0m Fetching available models...\rgemini-4-neon-medium           Gemini 4 Neon (Medium)\n'
      + 'gemini-4-carbon-high           Gemini 4 Carbon (High)\n';
    expect(parseAgyModels(out)).toEqual([
      { model: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { model: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    ]);
  });

  it('ignores sign-in errors and non-model prose', () => {
    const out = 'Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n';
    expect(parseAgyModels(out)).toEqual([]);
  });
});

describe('AgyModelSource', () => {
  it('caches a fetched list until TTL, then refreshes in the background (stale-while-revalidate)', async () => {
    let clock = 1_000;
    let call = 0;
    const run = vi.fn(async () => {
      call += 1;
      return call === 1
        ? 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
        : 'gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-5-argon-high\tGemini 5 Argon (High)\n';
    });
    const src = new AgyModelSource({
      resolveBin: async () => '/usr/local/bin/agy',
      run,
      envs: () => [{ HOME: '/h1' }],
      now: () => clock,
      ttlMs: 10_000,
    });

    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
    expect(run).toHaveBeenCalledTimes(1);

    // Within TTL: served straight from cache.
    clock += 5_000;
    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
    expect(run).toHaveBeenCalledTimes(1);

    // Past TTL: returns stale list immediately and refreshes in background.
    clock += 6_000;
    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledTimes(2);
    expect(await src.list()).toEqual([
      { model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { model: 'gemini-5-argon-high', label: 'Gemini 5 Argon (High)' },
    ]);
  });

  it('tries candidate account environments in order until one returns models', async () => {
    const seen: string[] = [];
    const run = vi.fn(async (_bin: string, env: Record<string, string>) => {
      seen.push(env.HOME ?? '');
      if (env.HOME === '/signed-out') throw new Error('Please sign in');
      return 'gemini-4-neon-high\tGemini 4 Neon (High)\n';
    });
    const src = new AgyModelSource({
      resolveBin: async () => '/bin/agy',
      run,
      envs: () => [{ HOME: '/signed-out' }, { HOME: '/signed-in' }],
    });
    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
    expect(seen).toEqual(['/signed-out', '/signed-in']);
  });

  it('deduplicates concurrent calls and refetches immediately after invalidate()', async () => {
    let clock = 1_000;
    let call = 0;
    const run = vi.fn(async () => {
      call += 1;
      await new Promise((r) => setTimeout(r, 10));
      return call === 1 ? 'Error: Please sign in\n' : 'gemini-4-neon-high\tGemini 4 Neon (High)\n';
    });
    const src = new AgyModelSource({
      resolveBin: async () => '/bin/agy',
      run,
      envs: () => [{}],
      now: () => clock,
      failTtlMs: 30_000,
    });

    const [a, b] = await Promise.all([src.list(), src.list()]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);

    // Still backed off before invalidate().
    clock += 1_000;
    expect(await src.list()).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);

    // After sign-in invalidation, fetches right away.
    src.invalidate();
    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('returns [] when agy is not installed without invoking run', async () => {
    const run = vi.fn();
    const src = new AgyModelSource({ resolveBin: async () => null, run });
    expect(await src.list()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('bounds cold wait time so a wedged CLI does not block the settings route', async () => {
    let resolveRun!: (v: string) => void;
    const run = vi.fn(() => new Promise<string>((r) => { resolveRun = r; }));
    const src = new AgyModelSource({
      resolveBin: async () => '/bin/agy',
      run,
      envs: () => [{}],
      waitMs: 20,
    });
    expect(await src.list()).toEqual([]);
    // When the slow CLI eventually finishes, the result is cached for the next call.
    resolveRun('gemini-4-neon-high\tGemini 4 Neon (High)\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(await src.list()).toEqual([{ model: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  });
});
