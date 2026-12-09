import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkEntries } from './link-entries.js';

// Plan 2026-12-08 Task 12 and Review Focus 1: a folder that mirrors a real folder with symlinks.
// Real temp folders and real symlinks. The rule under test: only a symlink is ever removed or
// re-pointed; a real file or folder in the mirror is never replaced, and no step writes into, or
// deletes from, the real folder.

let root: string;
let real: string;
let dir: string;
const isLink = (p: string) => fs.lstatSync(p).isSymbolicLink();
const isRealDir = (p: string) => { const s = fs.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); };

/** Every path under a folder, with its kind and (for a file) its content: a snapshot to compare. */
function snapshot(top: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      const st = fs.lstatSync(p);
      const rel = path.relative(top, p);
      if (st.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(p)}`;
      else if (st.isDirectory()) { out[rel] = 'dir'; walk(p); }
      else out[rel] = `file:${fs.readFileSync(p, 'utf8')}`;
    }
  };
  walk(top);
  return out;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'link-entries-'));
  real = path.join(root, 'real');
  dir = path.join(root, 'dir');
  fs.mkdirSync(path.join(real, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(real, 'keep'), { recursive: true });
  fs.writeFileSync(path.join(real, 'a.txt'), 'real a');
  fs.writeFileSync(path.join(real, 'sub', 'b.txt'), 'real b');
  fs.writeFileSync(path.join(real, 'sub', 'secret.json'), 'real secret');
  fs.writeFileSync(path.join(real, 'keep', 'c.txt'), 'real c');
  fs.mkdirSync(dir);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('linkEntries', () => {
  it('links every entry; a hole gets no link; the folder above a hole is real and mirrored', () => {
    const before = snapshot(real);
    linkEntries(real, dir, ['sub/secret.json']);
    expect(fs.readlinkSync(path.join(dir, 'a.txt'))).toBe(path.join(real, 'a.txt'));
    expect(isRealDir(path.join(dir, 'sub'))).toBe(true);
    expect(fs.statSync(path.join(dir, 'sub')).mode & 0o777).toBe(0o700);
    expect(fs.readlinkSync(path.join(dir, 'sub', 'b.txt'))).toBe(path.join(real, 'sub', 'b.txt'));
    expect(fs.existsSync(path.join(dir, 'sub', 'secret.json'))).toBe(false);
    expect(() => fs.lstatSync(path.join(dir, 'sub', 'secret.json'))).toThrow();
    expect(isLink(path.join(dir, 'keep'))).toBe(true);
    expect(snapshot(real)).toEqual(before); // the real folder is untouched
  });

  it('a named real folder is a real folder', () => {
    linkEntries(real, dir, [], ['keep']);
    expect(isRealDir(path.join(dir, 'keep'))).toBe(true);
    expect(fs.readlinkSync(path.join(dir, 'keep', 'c.txt'))).toBe(path.join(real, 'keep', 'c.txt'));
  });

  it('a hole deeper down makes each folder above it real', () => {
    fs.mkdirSync(path.join(real, 'x', 'y'), { recursive: true });
    fs.writeFileSync(path.join(real, 'x', 'y', 'z.json'), 'deep');
    fs.writeFileSync(path.join(real, 'x', 'y', 'ok.txt'), 'ok');
    fs.writeFileSync(path.join(real, 'x', 'top.txt'), 'top');
    linkEntries(real, dir, ['x/y/z.json']);
    expect(isRealDir(path.join(dir, 'x'))).toBe(true);
    expect(isRealDir(path.join(dir, 'x', 'y'))).toBe(true);
    expect(isLink(path.join(dir, 'x', 'top.txt'))).toBe(true);
    expect(isLink(path.join(dir, 'x', 'y', 'ok.txt'))).toBe(true);
    expect(() => fs.lstatSync(path.join(dir, 'x', 'y', 'z.json'))).toThrow();
  });

  // Review Focus 1.
  it('a second run follows the real folder', () => {
    linkEntries(real, dir, ['sub/secret.json']);
    fs.writeFileSync(path.join(real, 'new.txt'), 'new');
    fs.rmSync(path.join(real, 'a.txt'));
    fs.writeFileSync(path.join(real, 'sub', 'later.txt'), 'later');
    linkEntries(real, dir, ['sub/secret.json']);
    expect(fs.readlinkSync(path.join(dir, 'new.txt'))).toBe(path.join(real, 'new.txt'));
    expect(() => fs.lstatSync(path.join(dir, 'a.txt'))).toThrow();
    expect(fs.readlinkSync(path.join(dir, 'sub', 'later.txt'))).toBe(path.join(real, 'sub', 'later.txt'));
  });

  // Review Focus 1.
  it('a real file in the mirror is never replaced or removed', () => {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'secret.json'), 'mine');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'mine too');
    linkEntries(real, dir, ['sub/secret.json']);
    linkEntries(real, dir, ['sub/secret.json']);
    expect(isLink(path.join(dir, 'a.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('mine too');
    expect(fs.readFileSync(path.join(dir, 'sub', 'secret.json'), 'utf8')).toBe('mine');
    expect(fs.readFileSync(path.join(real, 'a.txt'), 'utf8')).toBe('real a');
    expect(fs.readFileSync(path.join(real, 'sub', 'secret.json'), 'utf8')).toBe('real secret');
  });

  it('a real file where a real folder is wanted stays a file, and nothing is written below it', () => {
    fs.writeFileSync(path.join(dir, 'sub'), 'a file the account wrote');
    linkEntries(real, dir, ['sub/secret.json']);
    expect(fs.readFileSync(path.join(dir, 'sub'), 'utf8')).toBe('a file the account wrote');
  });

  it('a real folder that the account made, with its own files, keeps them; its new entries are linked beside them', () => {
    fs.mkdirSync(path.join(dir, 'keep'));
    fs.writeFileSync(path.join(dir, 'keep', 'own.txt'), 'own');
    fs.writeFileSync(path.join(dir, 'keep', 'c.txt'), 'own c');
    linkEntries(real, dir, []);
    expect(isRealDir(path.join(dir, 'keep'))).toBe(true); // a real folder at a link place is left alone
    expect(fs.readFileSync(path.join(dir, 'keep', 'own.txt'), 'utf8')).toBe('own');
    expect(fs.readFileSync(path.join(dir, 'keep', 'c.txt'), 'utf8')).toBe('own c');
  });

  it('a link at a place that is now a hole is removed', () => {
    linkEntries(real, dir, []);
    expect(isLink(path.join(dir, 'a.txt'))).toBe(true);
    linkEntries(real, dir, ['a.txt']);
    expect(() => fs.lstatSync(path.join(dir, 'a.txt'))).toThrow();
    expect(fs.readFileSync(path.join(real, 'a.txt'), 'utf8')).toBe('real a'); // only the link went
  });

  it('a link to a folder where a real folder is now wanted becomes a real folder; the real folder keeps every file', () => {
    linkEntries(real, dir, []);
    expect(isLink(path.join(dir, 'sub'))).toBe(true);
    const before = snapshot(real);
    linkEntries(real, dir, ['sub/secret.json']);
    expect(isRealDir(path.join(dir, 'sub'))).toBe(true);
    expect(() => fs.lstatSync(path.join(dir, 'sub', 'secret.json'))).toThrow();
    expect(snapshot(real)).toEqual(before); // nothing was written into, or deleted from, real/sub
  });

  // Review A7: a link the mirror did not make (the CLI's own) is left alone, as a real file is.
  it('a link that points somewhere else is left as it is; its target keeps its file', () => {
    const other = path.join(root, 'other.txt');
    fs.writeFileSync(other, 'other');
    fs.symlinkSync(other, path.join(dir, 'a.txt'));
    linkEntries(real, dir, []);
    expect(fs.readlinkSync(path.join(dir, 'a.txt'))).toBe(other);
    expect(fs.readFileSync(other, 'utf8')).toBe('other');
  });

  it('a dead link that the mirror did not make stays; a dead mirror link goes', () => {
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(dir, 'own-dead'));
    linkEntries(real, dir, []);
    fs.rmSync(path.join(real, 'a.txt'));
    linkEntries(real, dir, []);
    expect(fs.readlinkSync(path.join(dir, 'own-dead'))).toBe(path.join(root, 'nowhere'));
    expect(() => fs.lstatSync(path.join(dir, 'a.txt'))).toThrow();
  });

  it('at a hole: a foreign link stays, and a link that reaches the real entry in another spelling goes', () => {
    const other = path.join(root, 'other.json');
    fs.writeFileSync(other, 'other');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.symlinkSync(other, path.join(dir, 'sub', 'secret.json'));
    linkEntries(real, dir, ['sub/secret.json']);
    expect(fs.readlinkSync(path.join(dir, 'sub', 'secret.json'))).toBe(other);
    fs.unlinkSync(path.join(dir, 'sub', 'secret.json'));
    fs.symlinkSync(path.join('..', '..', 'real', 'sub', 'secret.json'), path.join(dir, 'sub', 'secret.json'));
    linkEntries(real, dir, ['sub/secret.json']);
    expect(() => fs.lstatSync(path.join(dir, 'sub', 'secret.json'))).toThrow();
    expect(fs.readFileSync(path.join(real, 'sub', 'secret.json'), 'utf8')).toBe('real secret');
  });

  it('a dead link is removed, and only the link', () => {
    linkEntries(real, dir, []);
    fs.rmSync(path.join(real, 'keep'), { recursive: true });
    linkEntries(real, dir, []);
    expect(() => fs.lstatSync(path.join(dir, 'keep'))).toThrow();
    expect(fs.readFileSync(path.join(real, 'a.txt'), 'utf8')).toBe('real a');
  });

  it('a mirror that is itself a link is never written through', () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'a.txt'), 'elsewhere a');
    const linked = path.join(root, 'linked');
    fs.symlinkSync(elsewhere, linked);
    linkEntries(real, linked, []);
    expect(fs.readdirSync(elsewhere)).toEqual(['a.txt']);
    expect(fs.readFileSync(path.join(elsewhere, 'a.txt'), 'utf8')).toBe('elsewhere a');
  });

  it('a link inside the mirror that leads into the real folder is never recursed into', () => {
    // An old run linked `sub`; now `sub` must be real. Had the code followed the link, it would make
    // links (or remove one) inside real/sub.
    fs.symlinkSync(path.join(real, 'sub'), path.join(dir, 'sub'));
    const before = snapshot(real);
    linkEntries(real, dir, ['sub/secret.json'], ['sub']);
    expect(snapshot(real)).toEqual(before);
  });

  it('an absent real folder and a second run do not throw', () => {
    expect(() => linkEntries(path.join(root, 'nope'), dir, ['a'])).not.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(() => { linkEntries(real, dir, ['sub/secret.json']); linkEntries(real, dir, ['sub/secret.json']); }).not.toThrow();
    expect(() => linkEntries(real, path.join(root, 'absent-mirror'), [])).not.toThrow();
  });
});
