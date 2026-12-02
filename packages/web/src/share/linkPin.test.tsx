import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { Gate, PIN_RULE } from './Gate';
import { LINK_PIN_GLOBAL, takeLinkPin } from './linkPin';

// A share link can carry its PIN in the URL fragment (`#pin=`, owner request 2026-12-02). A classic
// script first in <head> (share-public/pin-boot.js) strips it before the app loads; the app takes the
// PIN once; the gate offers one click ("Join as <name>"), never an automatic join.

const PIN = 'K7Q2M4XP';
const BOOT = fs.readFileSync(path.resolve(import.meta.dirname, '../../share-public/pin-boot.js'), 'utf8');
const runBoot = () => new Function(BOOT)();
const g = window as unknown as Record<string, unknown>;
const go = (p: string) => history.replaceState(null, '', `${location.origin}${p}`);

function mockFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(url, init);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => { go('/'); delete g[LINK_PIN_GLOBAL]; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); localStorage.clear(); go('/'); delete g[LINK_PIN_GLOBAL]; });

describe('pin-boot.js (the first script in <head>)', () => {
  it('reads #pin=, strips it from the address bar, and leaves the PIN for the app once', () => {
    go(`/abcdefgh2345#pin=${PIN}`);
    runBoot();
    expect(location.hash).toBe('');
    expect(location.href).not.toContain(PIN);
    expect(location.pathname).toBe('/abcdefgh2345');
    expect(takeLinkPin()).toBe(PIN);
    expect(g[LINK_PIN_GLOBAL]).toBeUndefined();
    expect(takeLinkPin()).toBeNull();
  });

  it('keeps the other fragment parts (the hosted relay key) and removes only the PIN', () => {
    go(`/abcdefgh2345#k=abc_DEF-123&pin=${PIN}`);
    runBoot();
    expect(location.hash).toBe('#k=abc_DEF-123');
    expect(takeLinkPin()).toBe(PIN);
  });

  it('strips the PIN on every path: the home page and a path that is not a share id', () => {
    for (const p of ['/', '/not-a-share!', '/a/b/c']) {
      go(`${p}#pin=${PIN}`);
      runBoot();
      expect(location.hash).toBe('');
      expect(location.href).not.toContain(PIN);
    }
  });

  it('a `//<id>` path stays on this origin (no protocol-relative URL)', () => {
    go(`//abcdefgh2345#pin=${PIN}`);
    const origin = location.origin;
    runBoot();
    expect(location.origin).toBe(origin);
    expect(location.pathname).toBe('//abcdefgh2345');
    expect(location.hash).toBe('');
  });

  it('a replaceState that throws does not break the page', () => {
    go(`/abcdefgh2345#pin=${PIN}`);
    vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new Error('SecurityError'); });
    expect(() => runBoot()).not.toThrow();
    expect(takeLinkPin()).toBe(PIN);
  });

  it('no PIN in the fragment: changes nothing', () => {
    go('/abcdefgh2345#k=abc');
    const spy = vi.spyOn(history, 'replaceState');
    runBoot();
    expect(spy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#k=abc');
    expect(takeLinkPin()).toBeNull();
  });
});

describe('takeLinkPin without the boot script (fallback)', () => {
  it('still strips #pin= from the address bar and returns it', () => {
    go('/abcdefgh2345#pin=k7q2-m4xp');
    expect(takeLinkPin()).toBe(PIN);
    expect(location.hash).toBe('');
  });
  it('a `//<id>` path stays on this origin', () => {
    go(`//abcdefgh2345#pin=${PIN}`);
    expect(takeLinkPin()).toBe(PIN);
    expect(location.pathname).toBe('//abcdefgh2345');
    expect(location.hash).toBe('');
  });
  it('an empty #pin= is removed and gives null', () => {
    go('/abcdefgh2345#pin=');
    expect(takeLinkPin()).toBeNull();
    expect(location.hash).toBe('');
  });
});

class FakeWS {
  static urls: string[] = [];
  static last: FakeWS | null = null;
  readyState = 0;
  onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null; onerror: (() => void) | null = null;
  constructor(url: string) { FakeWS.urls.push(url); FakeWS.last = this; }
  send() {} close() {}
  addEventListener() {} removeEventListener() {}
}

describe('the page with a PIN link', () => {
  beforeEach(() => { FakeWS.urls = []; FakeWS.last = null; vi.stubGlobal('WebSocket', FakeWS); document.body.innerHTML = '<div id="root"></div>'; });
  // main.tsx mounts its own root (not RTL's): drop it so the next tests start on an empty page.
  afterEach(() => { document.body.innerHTML = ''; });

  async function boot(p: string) {
    go(p);
    runBoot();
    vi.resetModules();
    await import('./main');
  }

  it('the fragment is gone before any request; no PIN in a path, a query or the socket URL; one click joins', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const hashes: string[] = [];
    const fetchFn = mockFetch((url) => {
      hashes.push(location.hash);
      if (url.endsWith('/info')) return { status: 200, body: { exists: true, title: 'T' } };
      if (url.endsWith('/me')) return { status: 404, body: {} };
      return { status: 200, body: { ok: true, name: 'Ana' } };
    });
    await boot(`/abcdefgh2345#pin=${PIN}`);
    const btn = await screen.findByRole('button', { name: 'Join as Ana' });
    // No automatic join: only the check calls so far.
    expect(fetchFn.mock.calls.some(([u]) => String(u).endsWith('/join'))).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(fetchFn.mock.calls.some(([u]) => String(u).endsWith('/join'))).toBe(true));
    expect(hashes.every((h) => h === '')).toBe(true);
    for (const [u] of fetchFn.mock.calls) expect(String(u)).not.toContain(PIN);
    await waitFor(() => expect(FakeWS.urls.length).toBeGreaterThan(0));
    for (const u of FakeWS.urls) expect(u).not.toContain(PIN);
    const join = fetchFn.mock.calls.find(([u]) => String(u).endsWith('/join'))!;
    expect(join[1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ pin: PIN, name: 'Ana' }) }));
  });

  it('an invalid share id: the home page, and the PIN is gone from the address bar', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    await boot(`/not-a-share!#pin=${PIN}`);
    expect(location.hash).toBe('');
    for (const [u] of fetchFn.mock.calls) expect(String(u)).not.toContain(PIN);
  });

  it('a `//<id>` path: the share opens on this origin with the link PIN', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const origin = location.origin;
    mockFetch((url) => (url.endsWith('/info') ? { status: 200, body: { exists: true } } : { status: 404, body: {} }));
    await boot(`//abcdefgh2345#pin=${PIN}`);
    expect(await screen.findByRole('button', { name: 'Join as Ana' })).toBeTruthy();
    expect(location.origin).toBe(origin);
    expect(location.hash).toBe('');
  });

  it('after a sign-out, the second gate is the normal PIN prompt: the link PIN is not used again', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch((url) => {
      if (url.endsWith('/info')) return { status: 200, body: { exists: true } };
      if (url.endsWith('/me')) return { status: 404, body: {} };
      return { status: 200, body: { ok: true, name: 'Ana' } };
    });
    await boot(`/abcdefgh2345#pin=${PIN}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Join as Ana' }));
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    // The cookie stops working: the socket closes, the recheck finds no viewer, the gate comes back.
    act(() => { FakeWS.last!.onclose?.({ code: 1006, reason: '' }); });
    const pin = await screen.findByLabelText('PIN', {}, { timeout: 4000 });
    expect(pin).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Join as/ })).toBeNull();
    expect(fetchFn.mock.calls.filter(([u]) => String(u).endsWith('/join'))).toHaveLength(1);
  });
});

describe('the gate with a PIN from the link', () => {
  const setup = (props: Partial<{ locked: boolean; linkPin: string | null }> = {}) => {
    const onJoined = vi.fn();
    const onEnded = vi.fn();
    render(<Gate id="abcdefgh2345" onJoined={onJoined} onEnded={onEnded} linkPin={PIN} {...props} />);
    return { onJoined, onEnded };
  };

  it('a remembered name: one button "Join as <name>", no PIN step, and no join until the click', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: { ok: true, name: 'Ana' } }));
    const { onJoined } = setup();
    expect(screen.queryByLabelText('PIN')).toBeNull();
    expect(screen.queryByLabelText('Your name')).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchFn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Join as Ana' }));
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('Ana'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('/api/shares/abcdefgh2345/join', expect.objectContaining({ body: JSON.stringify({ pin: PIN, name: 'Ana' }) }));
  });

  it('"Use another name" shows the name field; Join uses the link PIN', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: { ok: true, name: 'Bo' } }));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Use another name' }));
    const name = screen.getByLabelText('Your name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Bo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(fetchFn).toHaveBeenCalledWith('/api/shares/abcdefgh2345/join', expect.objectContaining({ body: JSON.stringify({ pin: PIN, name: 'Bo' }) })));
  });

  it('no name yet: the name field and Join, no PIN step', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: { ok: true, name: 'Bo' } }));
    const { onJoined } = setup();
    expect(screen.queryByLabelText('PIN')).toBeNull();
    const name = screen.getByLabelText('Your name') as HTMLInputElement;
    expect(document.activeElement).toBe(name);
    expect(fetchFn).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'Bo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('Bo'));
    expect(fetchFn).toHaveBeenCalledWith('/api/shares/abcdefgh2345/join', expect.objectContaining({ body: JSON.stringify({ pin: PIN, name: 'Bo' }) }));
  });

  it('a wrong link PIN: the normal PIN prompt with the normal error, focus on the PIN', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 401, body: { error: 'wrong_pin' } }));
    const { onJoined } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Join as Ana' }));
    const pin = await screen.findByLabelText('PIN') as HTMLInputElement;
    expect(pin.value).toBe('');
    expect(screen.getByRole('alert').textContent).toBe('Wrong PIN. Check it with the owner and try again.');
    await waitFor(() => expect(document.activeElement).toBe(pin));
    expect(onJoined).not.toHaveBeenCalled();
  });

  it('the link PIN is used once: after any failed try it is the normal prompt', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 429, body: { error: 'rate_limited' } }));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Join as Ana' }));
    const pin = await screen.findByLabelText('PIN') as HTMLInputElement;
    expect(pin.value).toBe('');
    expect(screen.getByRole('alert').textContent).toBe('Too many tries. Wait a minute.');
  });

  it('an ended share: the ended screen, as with a typed PIN', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 410, body: {} }));
    const { onEnded } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Join as Ana' }));
    await waitFor(() => expect(onEnded).toHaveBeenCalled());
  });

  it('a malformed link PIN: the PIN prompt with the PIN rule, and no request', () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    setup({ linkPin: 'ABC' });
    expect(screen.getByLabelText('PIN')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(PIN_RULE);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a locked share: the normal prompt says it is locked, and no request', () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    setup({ locked: true });
    expect(screen.getByLabelText('PIN')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/Too many wrong PINs/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
