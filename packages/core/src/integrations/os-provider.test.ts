import { describe, expect, test, vi } from 'vitest';
import { BOOT_RETRY_DELAYS_MS, OsConnectionsProvider } from './os-provider.js';

const OK = {
  servers: [{ name: 'databricks', command: 'mcp-remote', args: ['https://mcp.example.com/databricks'] }],
  env: { DATABRICKS_TOKEN: 'short-lived' },
  systemPrompt: 'A databricks MCP server is available.',
  needsConsent: [{ id: 'google', label: 'Google', connectUrl: '/connections/google' }],
};

function provider(fetchImpl: any, opts: Record<string, unknown> = {}) {
  return new OsConnectionsProvider({
    baseUrl: 'https://os.example', boxToken: 'tok', ownerEmail: 'a@b.c',
    fetchImpl, ...opts,
  });
}

describe('OsConnectionsProvider', () => {
  test('disabled without a base url or token — a local daemon brokers nothing', () => {
    const p = new OsConnectionsProvider({ baseUrl: undefined, boxToken: undefined, fetchImpl: vi.fn() as any });
    expect(p.enabled).toBe(false);
    expect(p.getServerSpecs()).toEqual([]);
    expect(p.getSpawnEnv()).toEqual({});
  });

  test('refresh() stores specs, env and prompt, and authenticates as the box', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => OK });
    const p = provider(f);
    const s = await p.refresh();
    expect(s.servers).toHaveLength(1);
    expect(s.reachable).toBe(true);
    expect(p.getSpawnEnv()).toEqual({ DATABRICKS_TOKEN: 'short-lived' });
    expect(p.getSystemPrompt()).toContain('databricks');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://os.example/api/dispatch/connections');
    expect(init.headers['x-dispatch-box-token']).toBe('tok');
    expect(init.headers['x-dispatch-owner']).toBe('a@b.c');
  });

  test('an outage is distinguishable from "you have no tools"', async () => {
    // The whole point: collapsing these gives an agent that silently can't do
    // anything and can't explain why.
    const p = provider(vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const s = await p.refresh();
    expect(s.reachable).toBe(false);
    expect(s.error).toMatch(/ECONNREFUSED/);

    const empty = provider(vi.fn().mockResolvedValue({ ok: true, json: async () => ({ servers: [] }) }));
    const s2 = await empty.refresh();
    expect(s2.reachable).toBe(true);
    expect(s2.servers).toEqual([]);
    expect(s2.error).toBeNull();
  });

  test('a non-2xx is treated as unreachable, not as an empty tool set', async () => {
    const p = provider(vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }));
    expect((await p.refresh()).reachable).toBe(false);
  });

  test('keeps the last good specs through an outage rather than disarming agents', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => OK })
      .mockRejectedValueOnce(new Error('boom'));
    const p = provider(f);
    await p.refresh();
    const s = await p.refresh();
    expect(s.servers).toHaveLength(1);   // retained
    expect(s.reachable).toBe(false);     // but flagged
  });

  test('getServerSpecs() is synchronous and serves cache within the TTL', async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => OK });
    const p = provider(f, { ttlMs: 60_000 });
    await p.refresh();
    expect(p.getServerSpecs()).toHaveLength(1);
    expect(p.getServerSpecs()).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(1);  // no refetch inside the TTL
  });

  test('concurrent refreshes coalesce into one request', async () => {
    let resolve!: (v: any) => void;
    const f = vi.fn().mockImplementation(() => new Promise((r) => { resolve = r; }));
    const p = provider(f);
    const a = p.refresh(); const b = p.refresh();
    resolve({ ok: true, json: async () => OK });
    await Promise.all([a, b]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('OsConnectionsProvider — the box <-> OS contract fields', () => {
  test('reads profile, entitled, osTools, osPublicUrl and the consent list (system, label, connectUrl)', async () => {
    const body = { servers: [], profile: 'business', entitled: ['google', 'zendesk'], osPublicUrl: 'https://os.example/', osTools: { url: 'https://os.internal/mcp' },
      needsConsent: [{ system: 'google', label: 'Google', connectUrl: 'https://os.example/c/google' }, { id: 'jira', connectUrl: '/c/jira' }, { label: 'no url' }] };
    const p = provider(vi.fn().mockResolvedValue({ ok: true, json: async () => body }));
    const s = await p.refresh();
    expect(s.profile).toBe('business');
    expect(s.entitled).toEqual(['google', 'zendesk']);
    expect(p.osToolsUrl()).toBe('https://os.internal/mcp');
    expect(s.osPublicUrl).toBe('https://os.example');
    expect(s.needsConsent).toEqual([
      { system: 'google', label: 'Google', connectUrl: 'https://os.example/c/google' },
      { system: 'jira', label: 'jira', connectUrl: '/c/jira' },
    ]);
  });

  test('onChange fires when the profile changes, and not for an identical answer', async () => {
    let profile = 'developer';
    const p = provider(vi.fn().mockImplementation(async () => ({ ok: true, json: async () => ({ servers: [], profile }) })));
    const seen: string[] = [];
    p.onChange((s) => seen.push(String(s.profile)));
    await p.refresh(); await p.refresh();
    profile = 'business';
    await p.refresh();
    expect(seen).toEqual(['developer', 'business']);
  });

  test('a failed fetch retries in the background until OS answers', async () => {
    const f = vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ ok: true, json: async () => ({ servers: [] }) });
    const p = provider(f, { retryMinMs: 5 });
    expect((await p.refresh()).reachable).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(p.snapshot().reachable).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    p.stop();
  });

  test('a spawn while OS is flagged unreachable asks OS again', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ok: true, json: async () => OK });
    const p = provider(f, { retryMinMs: 60_000 });
    await p.refresh();
    p.getServerSpecs();
    await new Promise((r) => setTimeout(r, 5));
    expect(p.snapshot().reachable).toBe(true);
    p.stop();
  });
});

describe('OsConnectionsProvider — the first answers after start (startBootRefresh)', () => {
  test('the quick schedule is 1, 2, 4, 8, 16 and 32 seconds: about a minute in all', () => {
    expect([...BOOT_RETRY_DELAYS_MS]).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
  });

  test('a first answer that does not settle is asked again at 1 s, then 2 s, not at the 60 s poll', async () => {
    vi.useFakeTimers();
    try {
      let models: string[] = [];
      const f = vi.fn(async () => ({ ok: true, json: async () => ({ servers: [], modelAccess: { models } }) }));
      const p = provider(f);
      const settled = vi.fn();
      p.onBootSettled(settled);
      const done = p.startBootRefresh((s) => (s.modelAccess?.models.length ?? 0) > 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(f).toHaveBeenCalledTimes(1);
      expect(p.bootSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f).toHaveBeenCalledTimes(2);
      models = ['claude-company'];
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
      expect(f).toHaveBeenCalledTimes(3);
      expect(p.bootSettled).toBe(true);
      expect(settled).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f).toHaveBeenCalledTimes(3);
      p.stop();
    } finally { vi.useRealTimers(); }
  });

  test('when the delays run out, the boot is settled anyway and the regular poll goes on', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ servers: [] }) }));
    const p = provider(f);
    await p.startBootRefresh(() => false, [1, 1]);
    expect(f).toHaveBeenCalledTimes(3);
    expect(p.bootSettled).toBe(true);
    p.stop();
  });

  test('an answer that settles at once asks one time only', async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ servers: [] }) }));
    const p = provider(f);
    await p.startBootRefresh();
    expect(f).toHaveBeenCalledTimes(1);
    expect(p.bootSettled).toBe(true);
    p.stop();
  });

  test('not hosted: settled at once, nothing asked', async () => {
    const f = vi.fn();
    const p = new OsConnectionsProvider({ baseUrl: undefined, boxToken: undefined, fetchImpl: f as any });
    expect(p.bootSettled).toBe(true);
    await p.startBootRefresh();
    expect(f).not.toHaveBeenCalled();
  });
});
