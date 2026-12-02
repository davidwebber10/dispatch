import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Gate, PIN_RULE } from './Gate';
import { takeLinkPin } from './linkPin';

// A share link can carry its PIN in the URL fragment (`#pin=`, owner request 2026-12-02): the page reads
// it, clears it from the address bar at once, and joins with it as if the viewer typed it.

const PIN = 'K7Q2M4XP';

function mockFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(url, init);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => { history.replaceState(null, '', '/'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); history.replaceState(null, '', '/'); });

describe('takeLinkPin', () => {
  it('reads #pin=, then removes the fragment from the address bar', () => {
    history.replaceState(null, '', `/abcdefgh2345#pin=${PIN}`);
    const spy = vi.spyOn(history, 'replaceState');
    expect(takeLinkPin()).toBe(PIN);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('');
    expect(location.href).not.toContain(PIN);
    expect(location.pathname).toBe('/abcdefgh2345');
  });

  it('takes a lower-case PIN with a dash', () => {
    history.replaceState(null, '', '/abcdefgh2345#pin=k7q2-m4xp');
    expect(takeLinkPin()).toBe(PIN);
    expect(location.hash).toBe('');
  });

  it('keeps the other fragment parts (the hosted relay key) and removes only the PIN', () => {
    history.replaceState(null, '', `/abcdefgh2345#k=abc_DEF-123&pin=${PIN}`);
    expect(takeLinkPin()).toBe(PIN);
    expect(location.hash).toBe('#k=abc_DEF-123');
  });

  it('no PIN in the fragment: returns null and leaves the address bar as it is', () => {
    history.replaceState(null, '', '/abcdefgh2345#k=abc');
    const spy = vi.spyOn(history, 'replaceState');
    expect(takeLinkPin()).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#k=abc');
    history.replaceState(null, '', '/abcdefgh2345');
    expect(takeLinkPin()).toBeNull();
  });

  it('an empty or malformed #pin= is still removed from the address bar', () => {
    history.replaceState(null, '', '/abcdefgh2345#pin=');
    expect(takeLinkPin()).toBeNull();
    expect(location.hash).toBe('');
    history.replaceState(null, '', '/abcdefgh2345#pin=abc');
    expect(takeLinkPin()).toBe('ABC');
    expect(location.hash).toBe('');
  });
});

describe('the page with a PIN link', () => {
  class FakeWS {
    static urls: string[] = [];
    readyState = 0;
    onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null; onclose: (() => void) | null = null; onerror: (() => void) | null = null;
    constructor(url: string) { FakeWS.urls.push(url); }
    send() {} close() {}
    addEventListener() {} removeEventListener() {}
  }

  it('clears the fragment before any network call, never sends the PIN in a path or query, and joins with it', async () => {
    history.replaceState(null, '', `/abcdefgh2345#pin=${PIN}`);
    document.body.innerHTML = '<div id="root"></div>';
    localStorage.setItem('lookwith:name', 'Ana');
    vi.stubGlobal('WebSocket', FakeWS);
    const hashes: string[] = [];
    const fetchFn = mockFetch((url) => {
      hashes.push(location.hash);
      if (url.endsWith('/info')) return { status: 200, body: { exists: true, title: 'T' } };
      if (url.endsWith('/me')) return { status: 404, body: {} };
      return { status: 200, body: { ok: true, name: 'Ana' } };
    });
    vi.resetModules();
    await import('./main');
    await waitFor(() => expect(fetchFn.mock.calls.some(([u]) => String(u).endsWith('/join'))).toBe(true));
    expect(hashes.length).toBeGreaterThan(0);
    expect(hashes.every((h) => h === '')).toBe(true);
    for (const [u] of fetchFn.mock.calls) expect(String(u)).not.toContain(PIN);
    for (const u of FakeWS.urls) expect(u).not.toContain(PIN);
    const join = fetchFn.mock.calls.find(([u]) => String(u).endsWith('/join'))!;
    expect(join[1]).toEqual(expect.objectContaining({ method: 'POST', body: JSON.stringify({ pin: PIN, name: 'Ana' }) }));
  });
});

describe('the gate with a PIN from the link', () => {
  const setup = (props: Partial<{ locked: boolean; linkPin: string | null }> = {}) => {
    const onJoined = vi.fn();
    const onEnded = vi.fn();
    render(<Gate id="abcdefgh2345" onJoined={onJoined} onEnded={onEnded} linkPin={PIN} {...props} />);
    return { onJoined, onEnded };
  };

  it('a remembered name: joins at once with the link PIN, no PIN step', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: { ok: true, name: 'Ana' } }));
    const { onJoined } = setup();
    expect(screen.queryByLabelText('PIN')).toBeNull();
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('Ana'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('/api/shares/abcdefgh2345/join', expect.objectContaining({ body: JSON.stringify({ pin: PIN, name: 'Ana' }) }));
  });

  it('no name yet: keeps the name step, hides the PIN step, and Join uses the link PIN', async () => {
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

  it('a wrong link PIN: the normal PIN prompt with the normal error', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 401, body: { error: 'wrong_pin' } }));
    const { onJoined } = setup();
    const pin = await screen.findByLabelText('PIN') as HTMLInputElement;
    expect(pin.value).toBe('');
    expect(screen.getByRole('alert').textContent).toBe('Wrong PIN. Check it with the owner and try again.');
    expect(onJoined).not.toHaveBeenCalled();
  });

  it('an ended share: the ended screen, as with a typed PIN', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 410, body: {} }));
    const { onEnded } = setup();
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

  it('a locked share: no automatic try; the normal prompt says it is locked', () => {
    localStorage.setItem('lookwith:name', 'Ana');
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    setup({ locked: true });
    expect(screen.getByLabelText('PIN')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/Too many wrong PINs/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('focus after a wrong link PIN', () => {
  it('moves to the PIN field', async () => {
    localStorage.setItem('lookwith:name', 'Ana');
    mockFetch(() => ({ status: 401, body: { error: 'wrong_pin' } }));
    render(<Gate id="abcdefgh2345" onJoined={vi.fn()} onEnded={vi.fn()} linkPin={PIN} />);
    const pin = await screen.findByLabelText('PIN');
    await waitFor(() => expect(document.activeElement).toBe(pin));
  });
});
