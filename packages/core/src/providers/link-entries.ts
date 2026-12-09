import fs from 'fs';
import path from 'path';

/**
 * A folder that mirrors a real folder with symlinks (plan 2026-12-08 Task 12). The home folder of an
 * Antigravity account is built with it: each entry of the real home is a link, except the entries
 * that hold a login ("holes").
 *
 * The safety rules, which the tests pin (link-entries.test.ts):
 *   - Only a symlink is ever removed or re-pointed (`unlink` of the link itself, never of its target).
 *     A real file or a real folder in the mirror is never replaced, moved or removed: the CLI that runs
 *     in the mirror may have written it (its own login, its own keychain).
 *   - Nothing is ever written through a link: the mirror, and each folder of it that is recursed into,
 *     must be a real folder (lstat), so no step can make or remove an entry inside the real folder.
 *   - Nothing is ever deleted recursively.
 * Every file system call is best effort, as `linkRealHome` in grok-home.ts is.
 */

function lstat(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

function isRealDir(p: string): boolean {
  const s = lstat(p);
  return !!s && s.isDirectory() && !s.isSymbolicLink();
}

/** Remove a symlink, never anything else. True when the place is free afterwards. */
function unlinkLink(p: string): boolean {
  const s = lstat(p);
  if (!s) return true;
  if (!s.isSymbolicLink()) return false;
  try { fs.unlinkSync(p); return true; } catch { return false; }
}

/** The entries below `name/` of a list of relative paths, with that prefix taken off. */
function below(list: readonly string[], name: string): string[] {
  const prefix = `${name}/`;
  return list.filter((h) => h.startsWith(prefix)).map((h) => h.slice(prefix.length)).filter(Boolean);
}

/**
 * Make `dir` mirror `realDir` with symlinks. `holes` are paths relative to `realDir` that get no link.
 * An entry with a hole below it, or one that `realFolders` names, is a real folder, mirrored the same way.
 *
 * For each entry `name` of `realDir` (an unreadable `realDir` is an empty one):
 *   1. `name` is a hole: a symlink at `dir/name` is removed; anything else there is left.
 *   2. A hole is below `name`, or `realFolders` names it: `dir/name` becomes a real folder (mode 0700;
 *      a symlink there is removed first), and it is mirrored the same way. A real FILE there is left,
 *      and nothing is written below it.
 *   3. Else: an absent `dir/name` gets the link; a symlink to another target is re-pointed; a real
 *      file or folder is left.
 * Then each symlink in `dir` whose target does not exist is removed.
 *
 * `dir` that is absent, or is not a real folder (a link, a file), is left as it is.
 */
export function linkEntries(realDir: string, dir: string, holes: readonly string[], realFolders: readonly string[] = []): void {
  if (!isRealDir(dir)) return;
  let names: string[];
  try { names = fs.readdirSync(realDir); } catch { names = []; }
  const self = path.resolve(dir);
  for (const name of names) {
    const place = path.join(dir, name);
    const target = path.join(realDir, name);
    // A real entry that IS the mirror (the mirror is inside the real folder): never link it to itself.
    if (path.resolve(target) === self) continue;
    if (holes.includes(name)) {
      unlinkLink(place);
      continue;
    }
    const holesBelow = below(holes, name);
    if (holesBelow.length > 0 || realFolders.includes(name)) {
      if (!unlinkLink(place) && !isRealDir(place)) continue; // a real file: left, nothing below it
      if (!lstat(place)) { try { fs.mkdirSync(place, { mode: 0o700 }); } catch { /* best effort */ } }
      // Recurse only into a real folder (lstat again: never through a link that appeared meanwhile).
      if (isRealDir(place)) linkEntries(target, place, holesBelow, below(realFolders, name));
      continue;
    }
    const st = lstat(place);
    if (st) {
      if (!st.isSymbolicLink()) continue; // a real file or folder: never replaced
      let current: string | null = null;
      try { current = fs.readlinkSync(place); } catch { /* unreadable: re-point it */ }
      if (current === target) continue;
      if (!unlinkLink(place)) continue;
    }
    try { fs.symlinkSync(target, place); } catch { /* best effort: a missing link is not fatal */ }
  }
  // Dead links: a symlink whose target is gone (an entry of the real folder was deleted).
  let mine: string[];
  try { mine = fs.readdirSync(dir); } catch { return; }
  for (const name of mine) {
    const p = path.join(dir, name);
    if (!lstat(p)?.isSymbolicLink()) continue;
    try { fs.statSync(p); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') unlinkLink(p);
    }
  }
}

/**
 * Remove every symlink below `dir`, at any depth, through real folders only. Real files and real
 * folders stay. A `dir` that is not a real folder is left. Used where a folder must hold no link.
 */
export function removeLinksBelow(dir: string): void {
  if (!isRealDir(dir)) return;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    const s = lstat(p);
    if (!s) continue;
    if (s.isSymbolicLink()) unlinkLink(p);
    else if (s.isDirectory()) removeLinksBelow(p);
  }
}
