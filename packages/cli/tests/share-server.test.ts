// `dispatch share-server deploy --domain <d> [--print]` and `dispatch share-server status`
// (docs/superpowers/specs/2026-12-01-share-thread-design.md "Deploy"). Exec and fetch are injected: no test deploys.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../src/index.js';
import { deploySteps, type ShareExec } from '../src/share-server.js';

let out: string[];
let dirs: string[] = [];
beforeEach(() => {
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

function repo(opts: { buildShare?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-cli-'));
  dirs.push(root);
  const lw = path.join(root, 'services', 'lookwith');
  fs.mkdirSync(lw, { recursive: true });
  fs.writeFileSync(path.join(lw, 'package.json'), JSON.stringify({ name: 'dispatch-lookwith', version: '1.2.3' }));
  fs.writeFileSync(path.join(lw, 'wrangler.example.jsonc'), [
    '// comment',
    '{',
    '  "name": "dispatch-lookwith",',
    '  "routes": [{ "pattern": "share.example.com", "custom_domain": true }],',
    '  "vars": { "VERSION": "1.0.0" }',
    '}',
  ].join('\n'));
  const web = path.join(root, 'packages', 'web');
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'dispatch-web', scripts: { build: 'x', ...(opts.buildShare === false ? {} : { 'build:share': 'vite build -c share' }) } }));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  return { root, lw, data };
}

const health = (version = '1.2.3') => vi.fn(async () => new Response(JSON.stringify({ ok: true, version, protocol: 1 }), { status: 200 }));

function ctxOf(r: ReturnType<typeof repo>, exec: ShareExec, fetchImpl = health(), shareVault: unknown = null) {
  return { daemon: {} as never, port: 3456, repoRoot: r.root, dataDir: r.data, shareExec: exec, shareFetch: fetchImpl as never, shareVault };
}
function fakeVault() {
  const f = { v: null as string | null, get: () => f.v, set: (x: string) => { f.v = x; return true; }, clear: () => { f.v = null; } };
  return f;
}

describe('share-server deploy', () => {
  test('runs the steps in order; the secret goes on stdin only; wrangler.jsonc has the domain and version; settings are saved 0600', async () => {
    const r = repo();
    const calls: { cmd: string; args: string[]; cwd: string; input?: string }[] = [];
    const exec: ShareExec = (cmd, args, o) => { calls.push({ cmd, args, cwd: o.cwd, input: o.input }); };
    const f = health();
    await runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, exec, f) as never);
    expect(calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
      'npm ci',
      'pnpm --filter dispatch-web build:share',
      'npx wrangler secret put OWNER_SECRET',
      'npx wrangler deploy',
    ]);
    expect(calls[0].cwd).toBe(r.lw);
    expect(calls[1].cwd).toBe(r.root);
    const saved = JSON.parse(fs.readFileSync(path.join(r.data, 'share-server.json'), 'utf8'));
    expect(saved.url).toBe('https://lookwith.example');
    expect(saved.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.statSync(path.join(r.data, 'share-server.json')).mode & 0o777).toBe(0o600);
    expect(calls[2].input).toBe(saved.secret);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(saved.secret);
    expect(out.join('\n')).not.toContain(saved.secret);
    const wr = fs.readFileSync(path.join(r.lw, 'wrangler.jsonc'), 'utf8');
    expect(wr).toContain('"pattern": "lookwith.example"');
    expect(wr).toContain('"VERSION": "1.2.3"');
    expect(wr).not.toContain('share.example.com');
    expect(f).toHaveBeenCalledWith('https://lookwith.example/api/health', expect.anything());
  });

  test('an existing secret is reused; other settings stay', async () => {
    const r = repo();
    const old = 'K'.repeat(43);
    fs.writeFileSync(path.join(r.data, 'share-server.json'), JSON.stringify({ url: 'https://old.example', secret: old, defaults: { mode: 'interact' } }));
    const calls: { input?: string }[] = [];
    await runCommand(['share-server', 'deploy', '--domain', 'new.example'], ctxOf(r, (_c, _a, o) => { calls.push({ input: o.input }); }) as never);
    const saved = JSON.parse(fs.readFileSync(path.join(r.data, 'share-server.json'), 'utf8'));
    expect(saved).toMatchObject({ url: 'https://new.example', secret: old, defaults: { mode: 'interact' } });
    expect(calls.some((c) => c.input === old)).toBe(true);
  });

  test('--print lists the steps and runs nothing, writes nothing', async () => {
    const r = repo();
    const exec = vi.fn();
    const f = health();
    await runCommand(['share-server', 'deploy', '--domain', 'lookwith.example', '--print'], ctxOf(r, exec, f) as never);
    expect(exec).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(r.lw, 'wrangler.jsonc'))).toBe(false);
    expect(fs.existsSync(path.join(r.data, 'share-server.json'))).toBe(false);
    const text = out.join('\n');
    expect(text).toContain('npm ci');
    expect(text).toContain('wrangler secret put OWNER_SECRET');
    expect(text).toContain('wrangler deploy');
  });

  test('no build:share script in the web package: a clear error before anything runs', async () => {
    const r = repo({ buildShare: false });
    const exec = vi.fn();
    await expect(runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, exec) as never)).rejects.toThrow(/build:share/);
    expect(exec).not.toHaveBeenCalled();
  });

  test('a bad or missing domain is refused', async () => {
    const r = repo();
    await expect(runCommand(['share-server', 'deploy'], ctxOf(r, vi.fn()) as never)).rejects.toThrow(/--domain/);
    for (const bad of ['https://x.example/', 'x.example/path', 'x.example:443', '-bad.example', 'a_b.example', 'localhost', 'x.example.', 'x..example', '"x.example"']) {
      await expect(runCommand(['share-server', 'deploy', '--domain', bad], ctxOf(r, vi.fn()) as never), bad).rejects.toThrow(/domain/);
    }
    expect(fs.existsSync(path.join(r.lw, 'wrangler.jsonc'))).toBe(false);
  });

  test('a failed step stops the deploy', async () => {
    const r = repo();
    const exec = vi.fn((cmd: string) => { if (cmd === 'npm') throw new Error('npm ci failed'); });
    await expect(runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, exec) as never)).rejects.toThrow(/npm ci failed/);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  test('deploySteps names every step', () => {
    const steps = deploySteps({ domain: 'a.example', repoRoot: '/r', webPackage: 'dispatch-web' });
    expect(steps.map((s) => s.title)).toHaveLength(7);
  });
});

describe('share-server status', () => {
  test('prints the URL and the server version, never the secret', async () => {
    const r = repo();
    fs.writeFileSync(path.join(r.data, 'share-server.json'), JSON.stringify({ url: 'https://lw.example', secret: 'Z'.repeat(43) }));
    await runCommand(['share-server', 'status'], ctxOf(r, vi.fn(), health('9.9.9')) as never);
    const text = out.join('\n');
    expect(text).toContain('https://lw.example');
    expect(text).toContain('9.9.9');
    expect(text).not.toContain('Z'.repeat(43));
  });
  test('not set up: says so', async () => {
    const r = repo();
    await runCommand(['share-server', 'status'], ctxOf(r, vi.fn()) as never);
    expect(out.join('\n')).toMatch(/not set up/i);
  });
});

describe('share-server: the owner secret (review item 10)', () => {
  test('deploy with a Keychain vault: the secret goes to the vault and to wrangler on stdin, never to the file', async () => {
    const r = repo();
    const v = fakeVault();
    const calls: { cmd: string; args: string[]; input?: string }[] = [];
    const exec: ShareExec = (cmd, args, o) => { calls.push({ cmd, args, input: o.input }); };
    await runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, exec, health(), v) as never);
    expect(v.v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.readFileSync(path.join(r.data, 'share-server.json'), 'utf8')).not.toContain(v.v!);
    expect(calls.find((c) => c.args.includes('secret'))?.input).toBe(v.v);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(v.v!);
  });

  test('rotate: a new secret to wrangler on stdin first, then saved; the old one is gone', async () => {
    const r = repo();
    const v = fakeVault();
    await runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, vi.fn(), health(), v) as never);
    const old = v.v;
    const calls: { args: string[]; input?: string }[] = [];
    await runCommand(['share-server', 'rotate'], ctxOf(r, (_c, args, o) => { calls.push({ args, input: o.input }); }, health(), v) as never);
    expect(v.v).not.toBe(old);
    expect(calls).toEqual([{ args: ['wrangler', 'secret', 'put', 'OWNER_SECRET'], input: v.v }]);
    expect(out.join('\n')).not.toContain(v.v!);
  });

  test('rotate: a failed wrangler step keeps the old secret', async () => {
    const r = repo();
    const v = fakeVault();
    await runCommand(['share-server', 'deploy', '--domain', 'lookwith.example'], ctxOf(r, vi.fn(), health(), v) as never);
    const old = v.v;
    await expect(runCommand(['share-server', 'rotate'], ctxOf(r, () => { throw new Error('wrangler failed'); }, health(), v) as never)).rejects.toThrow(/wrangler failed/);
    expect(v.v).toBe(old);
  });

  test('rotate with no server set up: a clear error', async () => {
    const r = repo();
    await expect(runCommand(['share-server', 'rotate'], ctxOf(r, vi.fn()) as never)).rejects.toThrow(/deploy/);
  });
});
