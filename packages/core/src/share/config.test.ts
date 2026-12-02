import { afterEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShareServerConfigStore, keychainVault, testShareServer, type SecretVault } from './config.js';
import { DEFAULT_SHARE_TOOLS } from './tool-gate.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'share-cfg-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const SECRET = 'S'.repeat(43);

describe('ShareServerConfigStore', () => {
  test('nothing saved: not configured, the default defaults', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(s.settings()).toEqual({ configured: false, url: null, defaults: { mode: 'view', minutes: 120, tools: DEFAULT_SHARE_TOOLS, approval: 'filter', maskSecrets: true } });
  });

  test('a PUT saves url + secret in share-server.json with mode 0600; settings never show the secret', () => {
    const dir = tmp();
    const s = new ShareServerConfigStore(dir);
    const out = s.update({ url: 'https://lookwith.me/', secret: SECRET });
    expect(out).toEqual({ configured: true, url: 'https://lookwith.me', defaults: { mode: 'view', minutes: 120, tools: DEFAULT_SHARE_TOOLS, approval: 'filter', maskSecrets: true } });
    expect(JSON.stringify(out)).not.toContain(SECRET);
    const file = path.join(dir, 'share-server.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ url: 'https://lookwith.me', secret: SECRET });
    expect(new ShareServerConfigStore(dir).read().secret).toBe(SECRET);
  });

  test('a PUT without a secret keeps the saved one; defaults are merged and checked', () => {
    const s = new ShareServerConfigStore(tmp());
    s.update({ url: 'https://a.example', secret: SECRET });
    s.update({ defaults: { mode: 'interact', minutes: 60, tools: ['Read'] } });
    expect(s.read().secret).toBe(SECRET);
    expect(s.settings().defaults).toEqual({ mode: 'interact', minutes: 60, tools: ['Read'], approval: 'filter', maskSecrets: true });
    s.update({ defaults: { maskSecrets: false } });
    expect(s.settings().defaults.maskSecrets).toBe(false);
    expect(() => s.update({ defaults: { maskSecrets: 'no' } as never })).toThrow(/maskSecrets/);
    s.update({ defaults: { approval: 'ask' } });
    expect(s.settings().defaults.approval).toBe('ask');
    expect(() => s.update({ defaults: { approval: 'yolo' } as never })).toThrow();
  });

  test('defaults that are not allowed together are refused (review items 4 and 9)', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(() => s.update({ defaults: { mode: 'interact', minutes: null } })).toThrow(/must end/);
    expect(() => s.update({ defaults: { tools: ['Bash'] } })).toThrow(/full control/);
    expect(() => s.update({ defaults: { tools: ['mcp__*'] } })).toThrow(/wildcard/);
    s.update({ defaults: { tools: ['Bash'], approval: 'ask' } });
    expect(s.settings().defaults.tools).toEqual(['Bash']);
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
    expect(s.update({ url: 'http://localhost:8799', secret: SECRET }).url).toBe('http://localhost:8799');
  });

  test('review 2 (L2): a URL with another origin needs a new secret in the same request', () => {
    const s = new ShareServerConfigStore(tmp());
    s.update({ url: 'https://a.example', secret: SECRET });
    expect(() => s.update({ url: 'https://evil.example' })).toThrow(/secret/);
    expect(s.read().url).toBe('https://a.example');
    s.update({ url: 'https://a.example/' }); // the same origin: fine
    s.update({ url: 'https://b.example', secret: 'N'.repeat(43) });
    expect(s.read()).toMatchObject({ url: 'https://b.example', secret: 'N'.repeat(43) });
  });

  test('an empty url clears it', () => {
    const s = new ShareServerConfigStore(tmp());
    s.update({ url: 'https://a.example', secret: SECRET });
    expect(s.update({ url: '' }).configured).toBe(false);
  });
});

describe('the owner secret in the Keychain (review item 10)', () => {
  function fakeVault(): SecretVault & { v: string | null } {
    const f = { v: null as string | null, get: () => f.v, set: (x: string) => { f.v = x; return true; }, clear: () => { f.v = null; } };
    return f;
  }
  test('with a vault, the secret lives there and never in the file', () => {
    const dir = tmp();
    const vault = fakeVault();
    const s = new ShareServerConfigStore(dir, vault);
    s.update({ url: 'https://a.example', secret: SECRET });
    expect(vault.v).toBe(SECRET);
    expect(fs.readFileSync(path.join(dir, 'share-server.json'), 'utf8')).not.toContain(SECRET);
    expect(s.read().secret).toBe(SECRET);
    expect(s.settings().configured).toBe(true);
    s.update({ secret: null });
    expect(vault.v).toBeNull();
  });
  test('a secret still in the file moves to the vault on the next read', () => {
    const dir = tmp();
    new ShareServerConfigStore(dir).update({ url: 'https://a.example', secret: SECRET });
    const vault = fakeVault();
    expect(new ShareServerConfigStore(dir, vault).read().secret).toBe(SECRET);
    expect(vault.v).toBe(SECRET);
    expect(fs.readFileSync(path.join(dir, 'share-server.json'), 'utf8')).not.toContain(SECRET);
  });
  test('a vault that refuses: the secret stays in the 0600 file', () => {
    const dir = tmp();
    const s = new ShareServerConfigStore(dir, { get: () => null, set: () => false, clear: () => {} });
    s.update({ url: 'https://a.example', secret: SECRET });
    expect(s.read().secret).toBe(SECRET);
    expect(fs.statSync(path.join(dir, 'share-server.json')).mode & 0o777).toBe(0o600);
  });
  test('keychainVault: the secret goes to `security -i` on stdin, never in argv', () => {
    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    let stored = '';
    const exec = (cmd: string, args: string[], input?: string) => {
      calls.push({ cmd, args, input });
      if (args[0] === '-i') { stored = /-w (\S+)/.exec(input ?? '')![1]; return { status: 0, stdout: '' }; }
      if (args[0] === 'find-generic-password') return stored ? { status: 0, stdout: `${stored}\n` } : { status: 44, stdout: '' };
      return { status: 0, stdout: '' };
    };
    const v = keychainVault(exec, 0);
    expect(v.get()).toBeNull();
    expect(v.set(SECRET)).toBe(true);
    expect(v.get()).toBe(SECRET);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(SECRET);
    expect(calls.find((c) => c.args[0] === '-i')?.input).toContain('add-generic-password -U -s dispatch-share-server');
    expect(v.set('has space in it and is long enough 1234567890')).toBe(false);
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
    const f = vi.fn(async (url: string) => (url.endsWith('/api/health') ? res(200, { ok: true, version: '1.0.0', protocol: 2 }) : res(200, { ok: true })));
    expect(await testShareServer({ url: 'https://a.example', secret: SECRET }, f as never)).toEqual({ ok: true, version: '1.0.0' });
    expect(f.mock.calls[0][0]).toBe('https://a.example/api/health');
    expect(f.mock.calls[1][0]).toBe('https://a.example/api/owner');
    expect((f.mock.calls[1][1] as RequestInit).headers).toEqual({ Authorization: `Bearer ${SECRET}` });
    // review 2 (L2): a redirect never carries the secret to another host.
    expect((f.mock.calls[0][1] as RequestInit).redirect).toBe('error');
    expect((f.mock.calls[1][1] as RequestInit).redirect).toBe('error');
  });

  test('an older server (protocol 1, or none) cannot carry end-to-end links: an error that says to update it', async () => {
    for (const protocol of [1, undefined]) {
      const f = vi.fn(async (url: string) => (url.endsWith('/api/health') ? res(200, { ok: true, version: '0.9.0', protocol }) : res(200, { ok: true })));
      const r = await testShareServer({ url: 'https://a.example', secret: SECRET }, f as never);
      expect(r).toMatchObject({ ok: false, version: '0.9.0' });
      expect(r.error).toMatch(/older version/);
    }
  });

  test('a refused secret or an unreachable server is an error with the version when known', async () => {
    const refused = vi.fn(async (url: string) => (url.endsWith('/api/health') ? res(200, { ok: true, version: '1.0.0', protocol: 2 }) : res(401, { error: 'unauthorized' })));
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
