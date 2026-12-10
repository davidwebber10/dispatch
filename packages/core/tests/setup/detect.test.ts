import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock node:child_process execFile BEFORE importing the module under test.
const execFileMock = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...args: any[]) => execFileMock(...args) }));
vi.mock('node:fs', () => ({ existsSync: (p: string) => fsExists(p) }));

let fsExists: (p: string) => boolean = () => false;

// promisify(execFile) appends the callback as the LAST arg, so calls arrive as
// (cmd, args, cb) for `which` and (cmd, args, opts, cb) with options. Treat the
// last argument as the callback regardless of arity.
function whenExec(impl: (cmd: string, args: string[], opts?: { env?: Record<string, string> }) => { stdout: string } | Error) {
  execFileMock.mockImplementation((...allArgs: any[]) => {
    const cb = allArgs[allArgs.length - 1];
    const [cmd, args] = allArgs as [string, string[]];
    const opts = allArgs.length > 3 ? allArgs[2] : undefined;
    const r = impl(cmd, args, opts);
    if (r instanceof Error) cb(r); else cb(null, { stdout: r.stdout, stderr: '' });
  });
}

import { detectProvider, detectTailscale, _resetAuthCache, setProviderProbeEnv } from '../../src/setup/detect.js';

describe('detectProvider', () => {
  // The signed-in cache is module-level and keyed by provider name, so a verdict from the
  // previous test would otherwise be reused here.
  beforeEach(() => { execFileMock.mockReset(); fsExists = () => false; _resetAuthCache(); });

  it('reports not installed when the binary is absent', async () => {
    whenExec((cmd) => cmd === 'which' ? new Error('not found') : { stdout: '' });
    const r = await detectProvider('claude');
    expect(r).toEqual({ name: 'claude', installed: false, signedIn: false });
  });

  it('reports installed + signedIn when binary and creds exist', async () => {
    fsExists = (p) => p.endsWith('/.claude') || p.endsWith('/.credentials.json');
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      return { stdout: '' };
    });
    const r = await detectProvider('claude');
    expect(r.installed).toBe(true);
    expect(r.version).toBe('claude 1.2.3');
    expect(r.signedIn).toBe(true);
  });

  it('signedIn is "unknown" when installed but no creds file', async () => {
    fsExists = (p) => p.endsWith('/.claude'); // dir exists, no creds file
    whenExec((cmd) => cmd === 'which' ? { stdout: '/usr/local/bin/claude\n' } : { stdout: '' });
    const r = await detectProvider('claude');
    expect(r.signedIn).toBe('unknown');
  });

  it('believes the CLI over the credential file — an EXPIRED token still has a file', async () => {
    // This is the whole reason for asking the CLI: logging out removes the file, but a
    // token that merely expired leaves it exactly where it was.
    fsExists = (p) => p.endsWith('/.claude') || p.endsWith('/.credentials.json');
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      return { stdout: JSON.stringify({ loggedIn: false }) };
    });
    const r = await detectProvider('claude');
    expect(r.signedIn).toBe(false);
  });

  it('falls back to the file when the status command cannot run', async () => {
    fsExists = (p) => p.endsWith('/.claude') || p.endsWith('/.credentials.json');
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      return new Error('spawn failed');
    });
    const r = await detectProvider('claude');
    expect(r.signedIn).toBe(true);
  });

  it('reuses a cached verdict, and re-asks when told to be fresh', async () => {
    fsExists = () => false;
    let statusCalls = 0;
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      statusCalls++;
      return { stdout: JSON.stringify({ loggedIn: true }) };
    });

    await detectProvider('claude');
    await detectProvider('claude');
    expect(statusCalls).toBe(1); // second read came from the cache

    await detectProvider('claude', { fresh: true });
    expect(statusCalls).toBe(2); // fresh bypasses it — the Re-check button's job
  });

  // Spec 2026-11-23 (one source for the Claude login): this check answers for the login of the
  // machine only. A token in the probe env, or in the daemon's own, must not answer for it: an
  // added account is checked by its own token (auth/claude-login-sources.ts, claudeSignedIn).
  it("asks the CLI for the login of the machine: a Claude token in the env never counts", async () => {
    const seen: (string | undefined)[] = [];
    whenExec((cmd, args, opts) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      seen.push(opts?.env?.CLAUDE_CODE_OAUTH_TOKEN);
      // A real CLI says "logged in" for a token in its env; the machine's own login is the marker here.
      return { stdout: JSON.stringify({ loggedIn: Boolean(opts?.env?.CLAUDE_CODE_OAUTH_TOKEN) || opts?.env?.MACHINE_LOGIN === 'yes' }) };
    });
    setProviderProbeEnv({ PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'test-token' });
    try {
      expect((await detectProvider('claude')).signedIn).toBe(false);
      expect(seen).toEqual(['']);
      // Setting the spawn env drops the cached "no", so the next check re-asks at once.
      setProviderProbeEnv({ PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'test-token', MACHINE_LOGIN: 'yes' });
      expect((await detectProvider('claude')).signedIn).toBe(true);
      expect(seen).toEqual(['', '']);
    } finally {
      setProviderProbeEnv({ ...process.env } as Record<string, string>);
    }
  });

  it("keeps the daemon's own env under the spawn env overlay — the CLI finds its keychain login by $USER", async () => {
    // The spawn env is an OVERLAY (PATH, BROWSER, DOPPLER_*, …) that the thread managers
    // merge over process.env. Handing it to execFile alone drops USER, and the macOS CLI
    // then looks up its keychain item under no account and reports loggedIn:false while
    // every thread runs signed in.
    const prevUser = process.env.USER;
    process.env.USER = 'someone';
    whenExec((cmd, args, opts) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      return { stdout: JSON.stringify({ loggedIn: opts?.env?.USER === 'someone' }) };
    });
    setProviderProbeEnv({ PATH: '/usr/bin', DOPPLER_TOKEN: 'x' });
    try {
      expect((await detectProvider('claude')).signedIn).toBe(true);
    } finally {
      process.env.USER = prevUser;
      setProviderProbeEnv({ ...process.env } as Record<string, string>);
    }
  });

  it('forgets the cached verdict when the CLI disappears', async () => {
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/local/bin/claude\n' };
      if (args.includes('--version')) return { stdout: 'claude 1.2.3\n' };
      return { stdout: JSON.stringify({ loggedIn: true }) };
    });
    expect((await detectProvider('claude')).signedIn).toBe(true);

    whenExec((cmd) => cmd === 'which' ? new Error('gone') : { stdout: '' });
    const r = await detectProvider('claude');
    expect(r).toEqual({ name: 'claude', installed: false, signedIn: false });
  });
});

describe('detectTailscale', () => {
  beforeEach(() => { execFileMock.mockReset(); fsExists = () => false; });

  it('not installed when binary missing and app bundle absent', async () => {
    whenExec((cmd) => cmd === 'which' ? new Error('nope') : { stdout: '' });
    const r = await detectTailscale(3456);
    expect(r).toEqual({ installed: false, running: false });
  });

  it('builds the URL from MagicDNS when running', async () => {
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/bin/tailscale\n' };
      if (args.includes('status')) return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-mac.tailnet.ts.net.' } }) };
      return { stdout: '' };
    });
    const r = await detectTailscale(3456);
    expect(r).toEqual({ installed: true, running: true, dnsName: 'my-mac.tailnet.ts.net', url: 'http://my-mac.tailnet.ts.net:3456' });
  });

  it('runs status with the CLI env (TAILSCALE_BE_CLI=1) and no peer list, also for the macOS app binary', async () => {
    fsExists = (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
    const seen: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    whenExec((cmd, args, opts) => {
      if (cmd === 'which') return new Error('not on PATH');
      seen.push({ cmd, args, env: opts?.env });
      if (opts?.env?.TAILSCALE_BE_CLI !== '1') return new Error('The Tailscale GUI failed to start');
      return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-mac.tailnet.ts.net.' } }) };
    });
    const r = await detectTailscale(3456);
    expect(r).toEqual({ installed: true, running: true, dnsName: 'my-mac.tailnet.ts.net', url: 'http://my-mac.tailnet.ts.net:3456' });
    expect(seen).toHaveLength(1);
    expect(seen[0].cmd).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
    expect(seen[0].args).toEqual(['status', '--json', '--peers=false']);
  });

  it('running:false (no url) when stopped', async () => {
    whenExec((cmd, args) => {
      if (cmd === 'which') return { stdout: '/usr/bin/tailscale\n' };
      if (args.includes('status')) return { stdout: JSON.stringify({ BackendState: 'Stopped', Self: { DNSName: 'x.ts.net.' } }) };
      return { stdout: '' };
    });
    const r = await detectTailscale(3456);
    expect(r.installed).toBe(true);
    expect(r.running).toBe(false);
    expect(r.url).toBeUndefined();
  });
});
