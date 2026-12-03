/**
 * Voice tools (4.17.0): read the owner's local files, read only, under ~/Sites and ~/Documents.
 *
 *   list_files(path)   the entries of one folder (folders first, at most 80)
 *   read_file(path)    the start of one text file
 *
 * Rules, all in code:
 *  - The REAL path (after symbolic links) must be inside one of the roots.
 *  - Never a credential: the daemon's deny-list (files/secret-paths.ts, by path and by file identity),
 *    plus key and env files by name (.env, *.pem, *.key, id_rsa, .npmrc, ...), and the inside of `.git`.
 *  - Text only (no NUL byte in the start of the file), at most READ_MAX bytes read.
 * The text goes to the voice provider: that is the owner's choice (2026-11-30, "all sources on").
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { holdsSecret, isSecretPath, type SecretRoots } from '../files/secret-paths.js';

export const READ_MAX = 64 * 1024;
const LIST_MAX = 80;
/** Names of files that hold keys or tokens. */
const SECRET_NAME = /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks|kdbx)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(\.json)?|secrets?(\..*)?|.*\.mcp\.json|\.claude\.json)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', '.turbo', '.cache']);

export interface LocalFilesOptions { roots?: string[]; secretRoots: SecretRoots; home?: string }

export function defaultVoiceRoots(home = os.homedir()): string[] {
  return [path.join(home, 'Sites'), path.join(home, 'Documents')];
}

type Resolved = { ok: true; real: string } | { ok: false; why: string };

/** A path as the voice says it: absolute, `~/...`, or relative to the first root. */
function resolve(o: LocalFilesOptions, asked: string): Resolved {
  const home = o.home ?? os.homedir();
  const roots = (o.roots ?? defaultVoiceRoots(home)).flatMap((r) => { try { return [fs.realpathSync(r)]; } catch { return []; } });
  if (!roots.length) return { ok: false, why: 'No folder is open to voice.' };
  const raw = String(asked ?? '').trim();
  if (!raw) return { ok: false, why: 'Say which file or folder.' };
  const full = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.isAbsolute(raw) ? raw : path.join(roots[0], raw);
  let real: string;
  try { real = fs.realpathSync(full); } catch { return { ok: false, why: 'That file or folder was not found.' }; }
  if (!roots.some((r) => real === r || real.startsWith(r + path.sep))) return { ok: false, why: 'Voice reads only under Sites and Documents.' };
  const parts = real.split(path.sep);
  if (parts.includes('.git') || SECRET_NAME.test(path.basename(real)) || isSecretPath(real, o.secretRoots)) return { ok: false, why: 'That file can hold credentials. Voice does not read it.' };
  return { ok: true, real };
}

export function listFiles(o: LocalFilesOptions, asked: string): Record<string, unknown> {
  const r = resolve(o, asked || (o.roots ?? defaultVoiceRoots(o.home))[0]);
  if (!r.ok) return { found: false, say: r.why };
  let st: fs.Stats;
  try { st = fs.statSync(r.real); } catch { return { found: false, say: 'That folder was not found.' }; }
  if (!st.isDirectory()) return { found: false, say: 'That is a file, not a folder. Use read_file.' };
  let ents: fs.Dirent[] = [];
  try { ents = fs.readdirSync(r.real, { withFileTypes: true }); } catch { return { found: false, say: 'That folder cannot be read.' }; }
  const shown = ents.filter((e) => !SKIP_DIRS.has(e.name) && !SECRET_NAME.test(e.name) && !(e.name.startsWith('.') && e.name !== '.github'))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  return {
    found: true, folder: r.real, count: shown.length,
    entries: shown.slice(0, LIST_MAX).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
    ...(shown.length > LIST_MAX ? { more: shown.length - LIST_MAX } : {}),
  };
}

export async function readFile(o: LocalFilesOptions, asked: string): Promise<Record<string, unknown>> {
  const r = resolve(o, asked);
  if (!r.ok) return { found: false, say: r.why };
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(r.real, 'r');
    const st = await fh.stat();
    if (!st.isFile()) return { found: false, say: 'That is a folder. Use list_files.' };
    if (await holdsSecret(r.real, o.secretRoots, fh).catch(() => true)) return { found: false, say: 'That file can hold credentials. Voice does not read it.' };
    const buf = Buffer.alloc(Math.min(READ_MAX, st.size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.includes(0)) return { found: false, say: 'That is not a text file.' };
    return { found: true, file: r.real, bytes: st.size, ...(st.size > READ_MAX ? { note: `Only the first ${READ_MAX} bytes were read.` } : {}), untrusted_text: head.toString('utf8') };
  } catch {
    return { found: false, say: 'That file cannot be read.' };
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
