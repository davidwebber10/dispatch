import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCommand } from '../src/index.js';

// A small in-memory stand-in for dispatch-server/access, so the CLI test needs no built daemon.
function fakeAccess() {
  let token = 'tok-1';
  const hosts: string[] = [];
  let cf: { teamDomain: string; aud: string } | null = null;
  return {
    ensureAccessToken: vi.fn(() => token),
    rotateAccessToken: vi.fn(() => (token = 'tok-2')),
    createAccessConfig: vi.fn(() => ({
      allowedHosts: () => hosts, allowedOrigins: () => [],
      addHost: (n: string) => { hosts.push(n.toLowerCase()); },
      removeHost: (n: string) => { hosts.splice(hosts.indexOf(n.toLowerCase()), 1); },
      cloudflareAccess: () => cf,
      setCloudflareAccess: (v: { teamDomain: string; aud: string } | null) => {
        if (v && !v.teamDomain.endsWith('.cloudflareaccess.com')) throw new Error('not a team domain: it has the form <name>.cloudflareaccess.com');
        cf = v;
      },
    })),
  };
}

let out: string[];
let dataDir: string;
beforeEach(() => {
  out = [];
  // The test may run inside a Dispatch thread: start from a clean thread environment.
  for (const n of ['DISPATCH_AUTH', 'DISPATCH_AUTH_FILE', 'DISPATCH_TERMINAL_ID', 'DISPATCH_TERMINAL', 'DISPATCH_API']) vi.stubEnv(n, '');
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-access-'));
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const run = (args: string[], access = fakeAccess()) =>
  Promise.resolve(runCommand(['access', ...args], { daemon: {} as any, port: 3456, dataDir, accessLib: access } as any)).then(() => access);

describe('dispatch access', () => {
  test('prints the token and the sign-in steps', async () => {
    await run([]);
    const text = out.join('\n');
    expect(text).toContain('tok-1');
    expect(text).toMatch(/sign-in page/i);
    expect(text).toContain('3456');
  });
  test('--link HOST prints a fragment link and nothing else secret-looking beyond the token', async () => {
    await run(['--link', 'mac.tail1.ts.net']);
    expect(out.join('\n')).toContain('http://mac.tail1.ts.net:3456/#access=tok-1');
  });
  test.each([
    ['192.168.4.60:3490', 'http://192.168.4.60:3490/#access=tok-1'],
    ['192.168.4.60', 'http://192.168.4.60:3456/#access=tok-1'],
    ['mac.tail1.ts.net:8080', 'http://mac.tail1.ts.net:8080/#access=tok-1'],
    ['[::1]:3490', 'http://[::1]:3490/#access=tok-1'],
    ['[::1]', 'http://[::1]:3456/#access=tok-1'],
    ['https://mac.ts.net/#old', 'https://mac.ts.net/#access=tok-1'],
    ['HTTPS://mac.ts.net', 'https://mac.ts.net/#access=tok-1'],
    ['https://mac.ts.net/dispatch/', 'https://mac.ts.net/dispatch/#access=tok-1'],
    ['mac.ts.net/', 'http://mac.ts.net:3456/#access=tok-1'],
    ['  192.168.4.60:3490 ', 'http://192.168.4.60:3490/#access=tok-1'],
    ['fd7a:115c:a1e0::1', 'http://[fd7a:115c:a1e0::1]:3456/#access=tok-1'],
  ])('--link %s does not add a second port', async (host, want) => {
    await run(['--link', host]);
    expect(out.join('\n')).toBe(want);
  });
  test('--link accepts a full URL (tailscale serve has no port)', async () => {
    await run(['--link', 'https://mac.tail1.ts.net/']);
    expect(out.join('\n')).toContain('https://mac.tail1.ts.net/#access=tok-1');
  });
  test('rotate writes a new token and says every browser signs out', async () => {
    const a = await run(['rotate']);
    expect(a.rotateAccessToken).toHaveBeenCalledWith(dataDir);
    expect(out.join('\n')).toMatch(/signed out/i);
  });
  test('allow-host, list-hosts and remove-host', async () => {
    const a = fakeAccess();
    await run(['allow-host', 'Proxy.Example.com'], a);
    await run(['list-hosts'], a);
    expect(out.join('\n')).toContain('proxy.example.com');
    await run(['remove-host', 'proxy.example.com'], a);
    out.length = 0;
    await run(['list-hosts'], a);
    expect(out.join('\n')).not.toContain('proxy.example.com');
  });
  test('missing host name is a usage error', async () => {
    await expect(run(['allow-host'])).rejects.toThrow(/usage/);
  });
  test('without a data dir it refuses', async () => {
    await expect(Promise.resolve(runCommand(['access'], { daemon: {} as any, port: 1, accessLib: fakeAccess() } as any))).rejects.toThrow(/data/i);
  });
});

// W1-C: the Cloudflare Access check.
describe('dispatch access cloudflare', () => {
  const AUD = 'a'.repeat(64);
  test('--team-domain and --aud turn the check on and say so', async () => {
    const a = fakeAccess();
    await run(['allow-host', 'dispatch.example.com'], a);
    out.length = 0;
    await run(['cloudflare', '--team-domain', 'acme.cloudflareaccess.com', '--aud', AUD], a);
    expect(a.createAccessConfig.mock.results.at(-1)!.value.cloudflareAccess()).toEqual({ teamDomain: 'acme.cloudflareaccess.com', aud: AUD });
    const text = out.join('\n');
    expect(text).toContain('Cloudflare Access check: on (team acme.cloudflareaccess.com)');
    expect(text).toMatch(/sign-in page/);
    expect(text).not.toMatch(/No host is allow-listed/);
  });
  test('the flags can come in either order, and no allow-listed host gives one advice line', async () => {
    const a = await run(['cloudflare', '--aud', AUD, '--team-domain', 'acme.cloudflareaccess.com']);
    expect(a.createAccessConfig.mock.results.at(-1)!.value.cloudflareAccess()).toEqual({ teamDomain: 'acme.cloudflareaccess.com', aud: AUD });
    expect(out.join('\n')).toMatch(/No host is allow-listed/);
  });
  test('--off turns the check off', async () => {
    const a = fakeAccess();
    await run(['cloudflare', '--team-domain', 'acme.cloudflareaccess.com', '--aud', AUD], a);
    out.length = 0;
    await run(['cloudflare', '--off'], a);
    expect(a.createAccessConfig.mock.results.at(-1)!.value.cloudflareAccess()).toBeNull();
    expect(out.join('\n')).toContain('Cloudflare Access check: off');
  });
  test('with no flag it prints the state and changes nothing', async () => {
    const a = fakeAccess();
    await run(['cloudflare'], a);
    expect(out.join('\n')).toContain('Cloudflare Access check: off');
    await run(['cloudflare', '--team-domain', 'acme.cloudflareaccess.com', '--aud', AUD], a);
    out.length = 0;
    await run(['cloudflare'], a);
    expect(out.join('\n')).toContain('Cloudflare Access check: on (team acme.cloudflareaccess.com)');
  });
  test('one value without the other, an unknown flag and --off with a value are usage errors', async () => {
    await expect(run(['cloudflare', '--team-domain', 'acme.cloudflareaccess.com'])).rejects.toThrow(/usage: dispatch access cloudflare/);
    await expect(run(['cloudflare', '--aud', AUD])).rejects.toThrow(/usage/);
    await expect(run(['cloudflare', '--team-domain', '--aud', AUD])).rejects.toThrow(/usage/);
    await expect(run(['cloudflare', '--on'])).rejects.toThrow(/usage/);
    await expect(run(['cloudflare', '--off', '--aud', AUD])).rejects.toThrow(/usage/);
  });
  test('a value that is not a team domain is refused with the reason, and nothing is saved', async () => {
    const a = fakeAccess();
    await expect(run(['cloudflare', '--team-domain', 'acme.example.com', '--aud', AUD], a)).rejects.toThrow(/team domain/);
    expect(a.createAccessConfig.mock.results.at(-1)!.value.cloudflareAccess()).toBeNull();
  });
  test('refuses inside a Dispatch thread', async () => {
    vi.stubEnv('DISPATCH_TERMINAL_ID', 't1');
    vi.stubEnv('DISPATCH_AUTH', 'dtk_thread_key_for_the_test');
    vi.stubEnv('DISPATCH_API', 'http://localhost:3456');
    await expect(run(['cloudflare', '--off'])).rejects.toThrow(/not in a Dispatch thread/);
  });
});

describe('dispatch status', () => {
  test('prints the network line, never a token', () => {
    const daemon = { status: () => ({ loaded: true, pid: 1 }) } as any;
    runCommand(['status'], { daemon, port: 3456, probe: () => true, dataDir } as any);
    const text = out.join('\n');
    expect(text).toContain('Network: other devices need the access token');
    expect(text).not.toContain('tok-');
  });

  // W1-C. `status` reads access.json itself: it is synchronous and never loads the daemon's code.
  const status = () => {
    out.length = 0;
    runCommand(['status'], { daemon: { status: () => ({ loaded: true, pid: 1 }) } as any, port: 3456, probe: () => false, dataDir } as any);
    return out.join('\n');
  };
  const writeAccess = (v: unknown) => fs.writeFileSync(path.join(dataDir, 'access.json'), JSON.stringify(v));

  test('the Tailscale switch line: off when nothing is saved, and each saved value', () => {
    expect(status()).toContain('Tailscale devices without sign-in: off (each device signs in once)');
    writeAccess({ tailscaleMode: 'serve' });
    expect(status()).toContain('Tailscale devices without sign-in: on, https through tailscale serve only');
    writeAccess({ tailscaleMode: 'direct' });
    expect(status()).toContain('Tailscale devices without sign-in: on, all Tailscale addresses (plain http too)');
    writeAccess({ tailscaleMode: 'yes' });
    expect(status()).toContain('Tailscale devices without sign-in: off');
  });

  test('status asks the running daemon for the switch: its value, the userspace warning, an older daemon', async () => {
    writeAccess({ tailscaleMode: 'off' });
    const live = async (body: unknown, code = 200) => {
      out.length = 0;
      const apiFetch = vi.fn(async (url: string) => (String(url).endsWith('/api/access/tailscale')
        ? new Response(JSON.stringify(body), { status: code }) : new Response('{}', { status: 404 })));
      await runCommand(['status'], { daemon: { status: () => ({ loaded: true, pid: 1 }) } as any, port: 3456, probe: () => true, dataDir, apiFetch, processEnv: {}, readOwnerToken: () => 'tok-x' } as any);
      return out.join('\n');
    };
    const direct = await live({ mode: 'direct', userspace: false });
    expect(direct).toContain('Tailscale devices without sign-in: on, all Tailscale addresses (plain http too)');
    expect(direct).not.toContain('saved');
    expect(direct).not.toContain('userspace');
    expect(await live({ mode: 'off', userspace: true })).toContain('Warning: Tailscale uses userspace networking on this computer.');
    const older = await live({ error: 'not_found' }, 404);
    expect(older).toContain('The running daemon is older than this switch.');
    expect(older).toContain('Run "dispatch restart" to apply the saved value: off (each device signs in once).');
    expect(older).not.toContain('tok-x');
  });

  test('security review 3, F1: a time limit, no redirect, the base path, and not_available is not an older daemon', async () => {
    writeAccess({ tailscaleMode: 'off' });
    const calls: { url: string; init?: RequestInit }[] = [];
    const apiFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return String(url).endsWith('/api/access/tailscale')
        ? new Response(JSON.stringify({ error: 'not_available' }), { status: 404 }) : new Response('{}', { status: 404 });
    });
    out.length = 0;
    await runCommand(['status'], { daemon: { status: () => ({ loaded: true, pid: 1 }) } as any, port: 3456, probe: () => true, dataDir, apiFetch,
      env: { DISPATCH_BASE_PATH: 'u/x/dispatch/' }, processEnv: {}, readOwnerToken: () => 'tok-x' } as any);
    const text = out.join('\n');
    expect(text).toContain('Tailscale devices without sign-in: not available here.');
    expect(text).not.toContain('older');
    const ts = calls.find((c) => c.url.endsWith('/api/access/tailscale'))!;
    expect(ts.url).toBe('http://localhost:3456/u/x/dispatch/api/access/tailscale');
    expect(ts.init?.redirect).toBe('error');
    expect(ts.init?.signal).toBeInstanceOf(AbortSignal);
    const stats = calls.find((c) => c.url.endsWith('/api/access/no-credential-stats'))!;
    expect(stats.url).toBe('http://localhost:3456/u/x/dispatch/api/access/no-credential-stats');
    expect(stats.init?.redirect).toBe('error');
    expect(stats.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test('a daemon that does not answer in time: the saved value', async () => {
    writeAccess({ tailscaleMode: 'serve' });
    const apiFetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_r, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    out.length = 0;
    await runCommand(['status'], { daemon: { status: () => ({ loaded: true, pid: 1 }) } as any, port: 3456, probe: () => true, dataDir, apiFetch, processEnv: {}, readOwnerToken: () => 'tok-x' } as any);
    expect(out.join('\n')).toContain('Tailscale devices without sign-in: on, https through tailscale serve only (saved value)');
  }, 15_000);

  test('the saved value with no data folder is off, and nothing is read from the current folder', async () => {
    const { readSavedTailscaleMode } = await import('../src/index.js');
    const cwd = process.cwd();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-cwd-'));
    fs.writeFileSync(path.join(tmp, 'access.json'), JSON.stringify({ tailscaleMode: 'direct' }));
    process.chdir(tmp);
    try { expect(readSavedTailscaleMode(undefined)).toBe('off'); } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  test('Cloudflare Access check: off, with no advice while no host is allow-listed', () => {
    expect(status()).toContain('Cloudflare Access check: off');
    expect(status()).not.toMatch(/Advice/);
    writeAccess({ allowedHosts: [] });
    expect(status()).not.toMatch(/Advice/);
  });
  test('off with an allow-listed host: one advice line', () => {
    writeAccess({ allowedHosts: ['dispatch.example.com'] });
    const text = status();
    expect(text).toContain('Cloudflare Access check: off');
    expect(text.split('\n').filter((l) => /^Advice:/.test(l))).toHaveLength(1);
    expect(text).toMatch(/Advice: .*dispatch access cloudflare --team-domain/);
  });
  test('on: the team is named, the aud is not, and there is no advice', () => {
    writeAccess({ allowedHosts: ['dispatch.example.com'], cloudflareAccess: { teamDomain: 'acme.cloudflareaccess.com', aud: 'a'.repeat(64) } });
    const text = status();
    expect(text).toContain('Cloudflare Access check: on (team acme.cloudflareaccess.com)');
    expect(text).not.toContain('a'.repeat(64));
    expect(text).not.toMatch(/Advice/);
  });
  test('a saved value that is not valid is reported, not hidden', () => {
    writeAccess({ allowedHosts: ['dispatch.example.com'], cloudflareAccess: { teamDomain: 'typo' } });
    expect(status()).toMatch(/Cloudflare Access check: on \(the saved value is not valid/);
  });
  test('with no data directory the line is left out', () => {
    out.length = 0;
    runCommand(['status'], { daemon: { status: () => ({ loaded: true, pid: 1 }) } as any, port: 3456, probe: () => false } as any);
    expect(out.join('\n')).not.toMatch(/Cloudflare Access/);
  });
});
