import fs from 'fs';
import path from 'path';

/**
 * A folder that mirrors a real folder with symlinks (plan 2026-12-08 Task 12). The home folder of an
 * Antigravity account is built with it: each entry of the real home is a link, except the entries
 * that hold a login ("holes").
 *
 * The safety rules, which the tests pin (link-entries.test.ts):
 *   - Only a symlink that the mirror made is ever removed (`unlink` of the link itself, never of its
 *     target); a link of the CLI's own is left (review A7).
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

/**
 * Whether the symlink at `place` is one the mirror made (review A7): its text, resolved from its own
 * folder, is `target`. `reaches` (for a hole and for a place that must be a real folder, where a link
 * would expose what the mirror hides): also a link in another spelling that resolves to the same file
 * as `target`. Any other link is the CLI's own and is never removed or re-pointed.
 */
function isMirrorLink(place: string, target: string, reaches = false): boolean {
  let raw: string;
  try { raw = fs.readlinkSync(place); } catch { return false; }
  if (path.resolve(path.dirname(place), raw) === path.resolve(target)) return true;
  if (!reaches) return false;
  try { return fs.realpathSync(place) === fs.realpathSync(target); } catch { return false; }
}

/** Remove the symlink at `place` when the mirror made it (isMirrorLink). True when the place is free afterwards. */
function unlinkMirrorLink(place: string, target: string, reaches = false): boolean {
  const s = lstat(place);
  if (!s) return true;
  if (!s.isSymbolicLink() || !isMirrorLink(place, target, reaches)) return false;
  return unlinkLink(place);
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
 * A "mirror link" is one this function made: a link to the matching entry below `realDir` (review A7).
 * Every other link is the CLI's own (agy makes links in its own folders) and is left as a real file is.
 *
 * For each entry `name` of `realDir` (an unreadable `realDir` is an empty one):
 *   1. `name` is a hole: a mirror link at `dir/name`, or a link that reaches `realDir/name`, is removed;
 *      anything else there is left.
 *   2. A hole is below `name`, or `realFolders` names it: `dir/name` becomes a real folder (mode 0700;
 *      a mirror link there, or one that reaches `realDir/name`, is removed first), and it is mirrored the
 *      same way. A real FILE or another link there is left, and nothing is written below it.
 *   3. Else: an absent `dir/name` gets the link; anything there (a link, a file, a folder) is left.
 * Then each mirror link in `dir` whose target does not exist is removed.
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
      unlinkMirrorLink(place, target, true);
      continue;
    }
    const holesBelow = below(holes, name);
    if (holesBelow.length > 0 || realFolders.includes(name)) {
      // A real file or a link of the CLI's own: left, nothing below it.
      if (!unlinkMirrorLink(place, target, true) && !isRealDir(place)) continue;
      if (!lstat(place)) { try { fs.mkdirSync(place, { mode: 0o700 }); } catch { /* best effort */ } }
      // Recurse only into a real folder (lstat again: never through a link that appeared meanwhile).
      if (isRealDir(place)) linkEntries(target, place, holesBelow, below(realFolders, name));
      continue;
    }
    if (lstat(place)) continue; // a link (the mirror's or the CLI's), a real file or folder: left
    try { fs.symlinkSync(target, place); } catch { /* best effort: a missing link is not fatal */ }
  }
  // Dead mirror links: the entry of the real folder was deleted. A dead link of the CLI's own stays.
  let mine: string[];
  try { mine = fs.readdirSync(dir); } catch { return; }
  for (const name of mine) {
    const p = path.join(dir, name);
    if (!lstat(p)?.isSymbolicLink()) continue;
    try { fs.statSync(p); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'ENOENT' || code === 'ENOTDIR') && isMirrorLink(p, path.join(realDir, name))) unlinkLink(p);
    }
  }
}

/**
 * Remove every mirror link below `dir`, at any depth, through real folders only: a link to the matching
 * entry below `realDir`, or one that reaches it in another spelling (review A7). Links that the CLI made
 * itself, real files and real folders stay. A `dir` that is not a real folder is left. Used where a
 * folder must hold no link into the real folder.
 */
export function removeLinksBelow(dir: string, realDir: string): void {
  if (!isRealDir(dir)) return;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const p = path.join(dir, name);
    const s = lstat(p);
    if (!s) continue;
    if (s.isSymbolicLink()) unlinkMirrorLink(p, path.join(realDir, name), true);
    else if (s.isDirectory()) removeLinksBelow(p, path.join(realDir, name));
  }
}
