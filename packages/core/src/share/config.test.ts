import { afterEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShareServerConfigStore, testShareServer } from './config.js';
import { DEFAULT_SHARE_TOOLS } from './tool-gate.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'share-cfg-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const SECRET = 'S'.repeat(43);

describe('ShareServerConfigStore', () => {
  test('nothing saved: not configured, the default defaults', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(s.settings()).toEqual({ configured: false, url: null, defaults: { mode: 'view', minutes: 120, tools: DEFAULT_SHARE_TOOLS, approval: 'filter' } });
  });

  test('a PUT saves url + secret in share-server.json with mode 0600; settings never show the secret', () => {
    const dir = tmp();
    const s = new ShareServerConfigStore(dir);
    const out = s.update({ url: 'https://lookwith.me/', secret: SECRET });
    expect(out).toEqual({ configured: true, url: 'https://lookwith.me', defaults: { mode: 'view', minutes: 120, tools: DEFAULT_SHARE_TOOLS, approval: 'filter' } });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    const file = path.join(dir, 'share-server.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ url: 'https://lookwith.me', secret: SECRET });
    expect(new ShareServerConfigStore(dir).read().secret).toBe(SECRET);
  });

  test('a PUT without a secret keeps the saved one; defaults are merged and checked', () => {
    const s = new ShareServerConfigStore(tmp());
    s.update({ url: 'https://a.example', secret: SECRET });
    s.update({ defaults: { mode: 'interact', minutes: null, tools: ['Read'] } });
    expect(s.read().secret).toBe(SECRET);
    expect(s.settings().defaults).toEqual({ mode: 'interact', minutes: null, tools: ['Read'], approval: 'filter' });
    s.update({ defaults: { approval: 'ask' } });
    expect(s.settings().defaults.approval).toBe('ask');
    expect(() => s.update({ defaults: { approval: 'yolo' } as never })).toThrow();
  });

  test('bad input throws a 400 error', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(() => s.update({ url: 'ftp://x' })).toThrow();
    expect(() => s.update({ url: 'http://example.com' })).toThrow(); // plain http only for this computer
    expect(() => s.update({ secret: 'short' })).toThrow();
    expect(() => s.update({ defaults: { mode: 'edit' } as never })).toThrow();
    expect(() => s.update({ defaults: { minutes: -5 } as never })).toThrow();
  });

  test('plain http is fine for a server on this computer (wrangler dev)', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(s.update({ url: 'http://127.0.0.1:8799' }).url).toBe('http://127.0.0.1:8799');
    expect(s.update({ url: 'http://localhost:8799' }).url).toBe('http://localhost:8799');
  });

  test('an empty url clears it', () => {
    const s = new ShareServerConfigStore(tmp());
    s.update({ url: 'https://a.example', secret: SECRET });
    expect(s.update({ url: '' }).configured).toBe(false);
  });
});

describe('testShareServer', () => {
  const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  test('not configured: an error, no request', async () => {
    const f = vi.fn();
    expect((await testShareServer({ url: null, secret: null }, f as never)).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  test('health then owner with the Bearer secret: ok and the version', async () => {
    const f = vi.fn(async (url: string) => (url.endsWith('/api/health') ? res(200, { ok: true, version: '1.0.0', protocol: 1 }) : res(200, { ok: true })));
    expect(await testShareServer({ url: 'https://a.example', secret: SECRET }, f as never)).toEqual({ ok: true, version: '1.0.0' });
    expect(f.mock.calls[0][0]).toBe('https://a.example/api/health');
    expect(f.mock.calls[1][0]).toBe('https://a.example/api/owner');
    expect((f.mock.calls[1][1] as RequestInit).headers).toEqual({ Authorization: `Bearer ${SECRET}` });
  });

  test('a refused secret or an unreachable server is an error with the version when known', async () => {
    const refused = vi.fn(async (url: string) => (url.endsWith('/api/health') ? res(200, { ok: true, version: '1.0.0' }) : res(401, { error: 'unauthorized' })));
    const r = await testShareServer({ url: 'https://a.example', secret: SECRET }, refused as never);
    expect(r.ok).toBe(false);
    expect(r.version).toBe('1.0.0');
    expect(r.error).toMatch(/secret/i);
    const down = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const d = await testShareServer({ url: 'https://a.example', secret: SECRET }, down as never);
    expect(d.ok).toBe(false);
    expect(d.error).toBeTruthy();
  });
});
