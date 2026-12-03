// packages/core/src/setup/agy-install.ts
//
// Install the Antigravity CLI (`agy`) from the app, with no shell and no remote script.
//
// Google's own installer (https://antigravity.google/cli/install.sh, read on 2026-11-27) does five
// things: read a manifest, download one file, check its SHA-512, copy it into place, then run
// `agy install`, which writes PATH lines into the person's shell profiles. This module does the
// first four itself and never does the fifth:
//
//   - The manifest host and the download prefix are constants. A manifest that points anywhere
//     else is refused, and no redirect is followed.
//   - The file must match the manifest's SHA-512.
//   - On macOS the binary must be signed by Google (Apple team EQHXZ8M8AV). The checksum comes from
//     the same service as the file, so the signature is the check that does not.
//   - It goes into ~/.dispatch/tools/bin, where Dispatch puts the other CLIs it installs. Every
//     thread has that folder on its PATH, so no shell profile changes.
//
// The CLI updates itself in place after this.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../platform/inherited-env.js';
import { privsep } from '../privsep/config.js';

export const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
export const AGY_DOWNLOAD_PREFIX = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';
export const AGY_SIGNING_TEAM = 'EQHXZ8M8AV';

const MAX_BYTES = 800 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export interface InstallStep { step: string; percent: number | null }

export interface AgyInstallDeps {
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  arch: string;
  /** Linux with the musl C library: Google has its own build. */
  musl: boolean;
  targetDir: string;
  run: (command: string, args: string[]) => Promise<{ ok: boolean; output: string }>;
  privilegeSeparated: boolean;
}

const run: AgyInstallDeps['run'] = (command, args) => new Promise((resolve) => {
  execFile(command, args, { timeout: 60_000, env: childEnv(), maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
    resolve({ ok: !err, output: `${stdout ?? ''}${stderr ?? ''}`.trim() || (err?.message ?? '') });
  });
});

export function defaultAgyDeps(): AgyInstallDeps {
  return {
    fetch: globalThis.fetch,
    platform: process.platform,
    arch: process.arch,
    musl: process.platform === 'linux' && ['x86_64', 'aarch64'].some((a) => fs.existsSync(`/lib/libc.musl-${a}.so.1`)),
    targetDir: path.join(os.homedir(), '.dispatch', 'tools', 'bin'),
    run,
    privilegeSeparated: privsep() !== null,
  };
}

/** Google's name for this machine, or null when Google has no build for it. */
export function agyPlatform(platform: NodeJS.Platform, arch: string, musl: boolean): string | null {
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
  if (!cpu || (platform !== 'darwin' && platform !== 'linux')) return null;
  return `${platform}_${cpu}${platform === 'linux' && musl ? '_musl' : ''}`;
}

interface Manifest { version: string; url: string; sha512: string }

/** The manifest, checked. Throws with a sentence a person can read. */
export function readManifest(raw: unknown): Manifest {
  const m = raw as Partial<Manifest> | null;
  if (!m || typeof m.version !== 'string' || typeof m.url !== 'string' || typeof m.sha512 !== 'string') throw new Error('Google’s release file is not in the expected form.');
  if (!/^[\w.+-]{1,64}$/.test(m.version) || !/^[0-9a-f]{128}$/.test(m.sha512)) throw new Error('Google’s release file is not in the expected form.');
  let url: URL;
  try { url = new URL(m.url); } catch { throw new Error('Google’s release file names a bad download address.'); }
  // `href` is the normalized form, so "..", user info or a port cannot pass the prefix check.
  if (url.href !== m.url || !m.url.startsWith(AGY_DOWNLOAD_PREFIX)) throw new Error(`Refused: the download address is not under ${AGY_DOWNLOAD_PREFIX}`);
  return { version: m.version, url: m.url, sha512: m.sha512 };
}

async function download(deps: AgyInstallDeps, m: Manifest, file: string, onStep: (s: InstallStep) => void): Promise<void> {
  const res = await deps.fetch(m.url, { redirect: 'error', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`The download failed (HTTP ${res.status}).`);
  const size = Number(res.headers.get('content-length')) || 0;
  const hash = createHash('sha512');
  const out = await fs.promises.open(file, 'w', 0o600);
  let got = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      got += chunk.length;
      if (got > MAX_BYTES) throw new Error('The download is much larger than expected. Stopped.');
      hash.update(chunk);
      await out.write(chunk);
      onStep({ step: 'Downloading', percent: size ? Math.min(100, Math.floor((got / size) * 100)) : null });
    }
  } finally { await out.close(); }
  if (hash.digest('hex') !== m.sha512) throw new Error('The checksum does not match. The file was not installed.');
}

/** Run the whole install. Never throws: a failure is `ok:false` with the reason in `output`. */
export async function installAgy(onStep: (s: InstallStep) => void, deps: AgyInstallDeps = defaultAgyDeps()): Promise<{ ok: boolean; output: string }> {
  let staging: string | null = null;
  try {
    if (deps.privilegeSeparated) throw new Error('This computer runs agents as another user. Install Antigravity in the machine image.');
    const platform = agyPlatform(deps.platform, deps.arch, deps.musl);
    if (!platform) throw new Error(`Google has no Antigravity build for ${deps.platform} on ${deps.arch}.`);

    onStep({ step: 'Reading Google’s release file', percent: null });
    const res = await deps.fetch(`${AGY_MANIFEST_BASE}${platform}.json`, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Google’s release server answered HTTP ${res.status}.`);
    const manifest = readManifest(await res.json().catch(() => null));

    fs.mkdirSync(deps.targetDir, { recursive: true });
    // Beside the target, so the last step is a rename on one file system.
    staging = fs.mkdtempSync(path.join(deps.targetDir, '.agy-install-'));
    const archive = new URL(manifest.url).pathname.endsWith('.tar.gz');
    const payload = path.join(staging, archive ? 'agy.tar.gz' : 'antigravity');
    await download(deps, manifest, payload, onStep);

    const binary = path.join(staging, 'antigravity');
    if (archive) {
      onStep({ step: 'Unpacking', percent: null });
      const untar = await deps.run('tar', ['-xzf', payload, '-C', staging, 'antigravity']);
      if (!untar.ok) throw new Error(`Could not unpack the download. ${untar.output}`);
    }
    if (!fs.lstatSync(binary).isFile()) throw new Error('The download does not hold the program file.');
    fs.chmodSync(binary, 0o755);

    if (deps.platform === 'darwin') {
      onStep({ step: 'Checking Google’s signature', percent: null });
      const signed = await deps.run('codesign', ['--verify', '--strict', `-R=anchor apple generic and certificate leaf[subject.OU] = "${AGY_SIGNING_TEAM}"`, binary]);
      if (!signed.ok) throw new Error(`The program is not signed by Google. It was not installed. ${signed.output}`);
    }

    onStep({ step: 'Starting it once', percent: null });
    const version = await deps.run(binary, ['--version']);
    if (!version.ok) throw new Error(`The program did not start. ${version.output}`);

    fs.renameSync(binary, path.join(deps.targetDir, 'agy'));
    return { ok: true, output: `Installed Antigravity ${manifest.version} from ${manifest.url}` };
  } catch (err) {
    const e = err as Error & { cause?: { message?: string } };
    // A network failure of fetch says only "fetch failed": the cause has the reason.
    return { ok: false, output: e.cause?.message ? `${e.message}: ${e.cause.message}` : e.message };
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
}
