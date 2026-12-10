import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

vi.mock('../../../api/client', () => ({ api: { getHarnessSettings: vi.fn() } }));

const lists = {
  settings: {}, opencodeKey: { secret: 'K', present: true },
  opencodeModels: [{ label: 'Open One', model: 'openrouter/one' }],
  codexModels: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }],
  cliModels: {
    codex: [{ label: 'GPT-9.2 Nova', model: 'gpt-9.2-nova' }],
    antigravity: [{ label: 'Gemini 4 Neon (High)', model: 'gemini-4-neon-high' }],
  },
};

describe('useDaemonModels', () => {
  beforeEach(() => { vi.resetModules(); });

  it('gives each type its own list, and never the other type\'s list', async () => {
    const { api } = await import('../../../api/client');
    vi.mocked(api.getHarnessSettings).mockResolvedValue(lists as never);
    const { useDaemonModels } = await import('./modelControls');
    const { result, rerender } = renderHook(({ t }) => useDaemonModels(t), { initialProps: { t: 'codex' as string | undefined } });
    await waitFor(() => expect(result.current).toEqual(lists.codexModels));
    rerender({ t: 'antigravity' });
    expect(result.current).not.toEqual(lists.codexModels);
    await waitFor(() => expect(result.current).toEqual(lists.cliModels.antigravity));
    rerender({ t: 'opencode' });
    expect(result.current).not.toEqual(lists.cliModels.antigravity);
    await waitFor(() => expect(result.current).toEqual(lists.opencodeModels));
    rerender({ t: 'claude-code' });
    const first = result.current;
    rerender({ t: 'claude-code' });
    expect(result.current).toEqual([]);
    expect(result.current).toBe(first);
  });

  it('asks again on the next mount after a failed ask', async () => {
    const { api } = await import('../../../api/client');
    vi.mocked(api.getHarnessSettings).mockReset().mockRejectedValueOnce(new Error('daemon restarting')).mockResolvedValue(lists as never);
    const { useDaemonModels } = await import('./modelControls');
    const a = renderHook(() => useDaemonModels('codex'));
    await waitFor(() => expect(api.getHarnessSettings).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(a.result.current).toEqual([]);
    a.unmount();
    const b = renderHook(() => useDaemonModels('codex'));
    await waitFor(() => expect(b.result.current).toEqual(lists.codexModels));
    expect(api.getHarnessSettings).toHaveBeenCalledTimes(2);
  });
});
