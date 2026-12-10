import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './client';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('api.setTailscaleAccess (security review 3, I1)', () => {
  it('gives up after its time limit', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn((_u: string, init?: RequestInit) => new Promise((_r, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })));
    const p = api.setTailscaleAccess('off', 10_000);
    const seen = expect(p).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(10_000);
    await seen;
  });
  it('other requests get no signal', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ mode: 'off', mayWiden: true, running: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', f);
    await api.getTailscaleAccess();
    expect((f.mock.calls[0] as unknown[])[1]).not.toHaveProperty('signal');
  });
});
