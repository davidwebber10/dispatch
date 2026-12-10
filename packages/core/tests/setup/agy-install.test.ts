import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_DOWNLOAD_PREFIX, AGY_MANIFEST_BASE, agyPlatform, installAgy, readManifest, type AgyInstallDeps } from '../../src/setup/agy-install.js';

const BODY = Buffer.from('#!/bin/sh\necho 1.5.18\n');
const SHA = createHash('sha512').update(BODY).digest('hex');
const URL_OK = `${AGY_DOWNLOAD_PREFIX}1.5.18-1/darwin-arm/agy`; // no .tar.gz: the file is the program

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inst-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function deps(over: Partial<AgyInstallDeps> & { manifest?: object; status?: number } = {}) {
  const { manifest = { version: '1.5.18', url: URL_OK, sha512: SHA }, status = 200, ...rest } = over;
  const fetched: [string, RequestInit | undefined][] = [];
  const commands: string[][] = [];
  const d: AgyInstallDeps = {
    platform: 'darwin', arch: 'arm64', musl: false, privilegeSeparated: false,
    targetDir: path.join(dir, 'bin'),
    fetch: (async (url: string, init?: RequestInit) => {
      fetched.push([url, init]);
      if (url.startsWith(AGY_MANIFEST_BASE)) return new Response(JSON.stringify(manifest), { status });
      return new Response(BODY, { headers: { 'content-length': String(BODY.length) } });
    }) as typeof fetch,
    run: async (command, args) => { commands.push([command, ...args]); return { ok: true, output: '1.5.18' }; },
    ...rest,
  };
  return { d, fetched, commands };
}
const target = () => path.join(dir, 'bin', 'agy');

describe('installAgy', () => {
  it('reads the pinned manifest, verifies, and puts the program in place', async () => {
    const { d, fetched, commands } = deps();
    const steps: string[] = [];
    const out = await installAgy((s) => steps.push(`${s.step}:${s.percent ?? ''}`), d);
    expect(out).toMatchObject({ ok: true, output: expect.stringContaining('1.5.18') });
    expect(fetched.map(([u]) => u)).toEqual([`${AGY_MANIFEST_BASE}darwin_arm64.json`, URL_OK]);
    expect(fetched.every(([, init]) => init?.redirect === 'error')).toBe(true);
    expect(fs.readFileSync(target())).toEqual(BODY);
    expect(fs.statSync(target()).mode & 0o111).not.toBe(0);
    expect(commands[0][0]).toBe('codesign');
    expect(commands[0].join(' ')).toContain('certificate leaf[subject.OU] = "EQHXZ8M8AV"');
    expect(steps).toContain('Downloading:100');
    expect(fs.readdirSync(path.join(dir, 'bin'))).toEqual(['agy']); // no staging left
  });

  it('unpacks an archive with tar', async () => {
    const { d, commands } = deps({ manifest: { version: '1.5.18', url: `${AGY_DOWNLOAD_PREFIX}x/cli.tar.gz`, sha512: SHA } });
    d.run = async (command, args) => {
      commands.push([command, ...args]);
      if (command === 'tar') fs.writeFileSync(path.join(args[3], 'antigravity'), 'bin');
      return { ok: true, output: '' };
    };
    expect((await installAgy(() => {}, d)).ok).toBe(true);
    expect(commands.map((c) => path.basename(c[0]))).toEqual(['tar', 'codesign', 'antigravity']);
  });

  it.each([
    ['another host', 'https://example.com/agy'],
    ['another bucket', 'https://storage.googleapis.com/evil/agy'],
    ['a path that climbs out', `${AGY_DOWNLOAD_PREFIX}../../evil/agy`],
    ['plain http', URL_OK.replace('https:', 'http:')],
  ])('refuses a manifest that points at %s, and downloads nothing', async (_n, url) => {
    const { d, fetched } = deps({ manifest: { version: '1', url, sha512: SHA } });
    expect((await installAgy(() => {}, d)).ok).toBe(false);
    expect(fetched).toHaveLength(1);
    expect(fs.existsSync(target())).toBe(false);
  });

  it('refuses a wrong checksum', async () => {
    const { d, commands } = deps({ manifest: { version: '1.5.18', url: URL_OK, sha512: 'a'.repeat(128) } });
    expect(await installAgy(() => {}, d)).toMatchObject({ ok: false, output: expect.stringContaining('checksum') });
    expect(commands).toEqual([]);
    expect(fs.existsSync(target())).toBe(false);
  });

  it('refuses a program that Google did not sign, and keeps nothing', async () => {
    const run = vi.fn(async (command: string) => ({ ok: command !== 'codesign', output: 'code failed to satisfy' }));
    const { d } = deps({ run });
    expect(await installAgy(() => {}, d)).toMatchObject({ ok: false, output: expect.stringContaining('not signed by Google') });
    expect(run).toHaveBeenCalledTimes(1); // the unsigned program never ran
    expect(fs.readdirSync(path.join(dir, 'bin'))).toEqual([]);
  });

  it('reports a server error, an unknown machine and a separated box in plain words', async () => {
    expect(await installAgy(() => {}, deps({ status: 503 }).d)).toMatchObject({ ok: false, output: expect.stringContaining('503') });
    expect(await installAgy(() => {}, deps({ arch: 'ia32' }).d)).toMatchObject({ ok: false, output: expect.stringContaining('no Antigravity build') });
    expect(await installAgy(() => {}, deps({ privilegeSeparated: true }).d)).toMatchObject({ ok: false });
  });

  it('names Google builds', () => {
    expect(agyPlatform('darwin', 'x64', false)).toBe('darwin_amd64');
    expect(agyPlatform('linux', 'arm64', true)).toBe('linux_arm64_musl');
    expect(agyPlatform('win32', 'x64', false)).toBeNull();
    expect(() => readManifest(null)).toThrow(/expected form/);
  });
});
