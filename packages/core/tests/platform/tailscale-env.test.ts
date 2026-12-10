import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TAILSCALE_MAC_APP_BIN, TAILSCALE_STATUS_MAX_BUFFER, tailscaleCliEnv } from '../../src/platform/tailscale-env.js';
import { tailscaleStatusWith } from '../../src/platform/darwin.js';

describe('tailscaleCliEnv', () => {
  test('adds TAILSCALE_BE_CLI=1 to the daemon env, so the macOS app binary is a CLI under launchd', () => {
    const env = tailscaleCliEnv({ HOME: '/Users/x', PATH: '/usr/bin' });
    expect(env.TAILSCALE_BE_CLI).toBe('1');
    expect(env.HOME).toBe('/Users/x');
    expect(env.PATH).toBe('/usr/bin');
  });
  test("drops the daemon's own secrets and PORT", () => {
    const env = tailscaleCliEnv({ PORT: '3456', DISPATCH_AUTH: 'k', DISPATCH_BOX_TOKEN: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c', USER: 'u' });
    expect(env).toEqual({ USER: 'u', TAILSCALE_BE_CLI: '1' });
  });
  test('defaults to process.env', () => {
    expect(tailscaleCliEnv().TAILSCALE_BE_CLI).toBe('1');
  });
});

describe('darwin tailscaleStatus', () => {
  test('runs the app binary with the CLI env, no peer list and a buffer bound', async () => {
    const calls: Array<{ bin: string; args: string[]; opts: { timeout: number; maxBuffer: number; env: Record<string, string> } }> = [];
    const r = await tailscaleStatusWith((bin, args, opts, cb) => {
      calls.push({ bin, args, opts });
      cb(null, JSON.stringify({ Self: { TailscaleIPs: ['100.64.0.9'], HostName: 'Mac', Online: true } }));
    });
    expect(r).toEqual({ ip: '100.64.0.9', hostname: 'Mac', online: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].bin).toBe(TAILSCALE_MAC_APP_BIN);
    expect(calls[0].args).toEqual(['status', '--json', '--peers=false']);
    expect(calls[0].opts.env.TAILSCALE_BE_CLI).toBe('1');
    expect(calls[0].opts.maxBuffer).toBe(TAILSCALE_STATUS_MAX_BUFFER);
    expect(calls[0].opts.maxBuffer).toBeGreaterThan(1024 * 1024);
  });
  test('the null shape when the binary fails (the GUI error) or prints no JSON', async () => {
    const none = { ip: null, hostname: null, online: false };
    expect(await tailscaleStatusWith((_b, _a, _o, cb) => cb(new Error('The Tailscale GUI failed to start'), ''))).toEqual(none);
    expect(await tailscaleStatusWith((_b, _a, _o, cb) => cb(null, 'not json'))).toEqual(none);
  });
});

/**
 * Every run of a Tailscale binary must take the CLI env. A file that names a Tailscale binary (the app
 * path, `tailscale.exe`, the shared constant, or a literal `tailscale` as the program of an exec or spawn
 * call) must call `tailscaleCliEnv(`, and so must each such call.
 */
describe('source scan: every Tailscale binary run uses tailscaleCliEnv', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const roots = [path.resolve(here, '../../src'), path.resolve(here, '../../../cli/src')];
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'dist') walk(p); continue; }
      if (/\.(ts|mts|js|mjs)$/.test(e.name) && !/\.test\.(ts|js)$/.test(e.name)) files.push(p);
    }
  };
  roots.forEach(walk);

  const NAMES_BINARY = /Tailscale\.app\/Contents\/MacOS|tailscale\.exe|TAILSCALE_MAC_APP_BIN/;
  const LITERAL_RUN = /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\(\s*['"`]tailscale(?:\.exe)?['"`]/;

  test('the scan sees the known call sites', () => {
    const rel = files.map((f) => path.relative(path.resolve(here, '../..'), f));
    for (const f of ['src/platform/darwin.ts', 'src/auth/tailscale-access.ts', 'src/setup/detect.ts', 'src/platform/wsl.ts']) expect(rel).toContain(f);
  });

  test('each file that runs a Tailscale binary calls tailscaleCliEnv', () => {
    const offenders: string[] = [];
    for (const f of files) {
      if (f.endsWith(path.join('platform', 'tailscale-env.ts'))) continue;
      const src = fs.readFileSync(f, 'utf-8');
      if (!(NAMES_BINARY.test(src) || LITERAL_RUN.test(src))) continue;
      if (!/\btailscaleCliEnv\(/.test(src)) offenders.push(f);
      // A literal `tailscale` run must carry the env in the same call.
      for (const m of src.matchAll(new RegExp(LITERAL_RUN.source, 'g'))) {
        const call = src.slice(m.index, src.indexOf(';', m.index));
        if (!/tailscaleCliEnv\(/.test(call)) offenders.push(`${f} @${m.index}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('no file keeps its own copy of the app path', () => {
    const copies = files.filter((f) => !f.endsWith(path.join('platform', 'tailscale-env.ts')) && /Tailscale\.app\/Contents\/MacOS/.test(fs.readFileSync(f, 'utf-8')));
    expect(copies).toEqual([]);
  });
});
