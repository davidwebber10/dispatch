import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_LINK_KEYCHAINS, AGY_LOGIN_FILES, refreshAgyAccountHome } from './agy-account-home.js';

// Plan 2026-12-08 Task 12: the home folder of an Antigravity account. A fake real home in a temp
// folder; the login file names here are made up (Task 11 recorded none).

let root: string;
let realHome: string;
let dir: string;
const isLink = (p: string) => fs.lstatSync(p).isSymbolicLink();
const isRealDir = (p: string) => { const s = fs.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); };
const gone = (p: string) => { try { fs.lstatSync(p); return false; } catch { return true; } };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  realHome = path.join(root, 'home');
  dir = path.join(root, 'data', 'agy-accounts', 'a2');
  fs.mkdirSync(path.join(realHome, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(realHome, 'Library', 'Preferences'), { recursive: true });
  fs.mkdirSync(path.join(realHome, 'Library', 'Keychains'), { recursive: true });
  fs.writeFileSync(path.join(realHome, '.zshrc'), 'z');
  fs.writeFileSync(path.join(realHome, '.gemini', 'GEMINI.md'), 'rules');
  fs.writeFileSync(path.join(realHome, '.gemini', 'login.json'), 'first login');
  fs.writeFileSync(path.join(realHome, 'Library', 'Preferences', 'p'), 'pref');
  fs.writeFileSync(path.join(realHome, 'Library', 'Keychains', 'login.keychain-db'), 'keychain');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('the shipped values (outcome K, no login file known)', () => {
  it('Keychains are not linked, and the list of login files is empty', () => {
    expect(AGY_LINK_KEYCHAINS).toBe(false);
    expect(AGY_LOGIN_FILES).toEqual([]);
  });

  it('with no login file known, .gemini is a real, EMPTY folder: no link at all', () => {
    refreshAgyAccountHome({ dir, realHome });
    expect(isRealDir(path.join(dir, '.gemini'))).toBe(true);
    expect(fs.readdirSync(path.join(dir, '.gemini'))).toEqual([]);
    expect(isLink(path.join(dir, '.zshrc'))).toBe(true);
    expect(isRealDir(path.join(dir, 'Library'))).toBe(true);
    // Preferences is a real folder of links (its com.apple.security.plist is a hole, review A11a).
    expect(isRealDir(path.join(dir, 'Library', 'Preferences'))).toBe(true);
    expect(isLink(path.join(dir, 'Library', 'Preferences', 'p'))).toBe(true);
    expect(gone(path.join(dir, 'Library', 'Keychains'))).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  // Review A11a (4.22.0): com.apple.security.plist can list keychains by full path, which would give
  // the account the first login's keychain. It is a hole too; the rest of Preferences stays linked.
  it('Library/Preferences/com.apple.security.plist is not linked; the other preferences are', () => {
    fs.writeFileSync(path.join(realHome, 'Library', 'Preferences', 'com.apple.security.plist'), 'keychain list');
    refreshAgyAccountHome({ dir, realHome });
    expect(isRealDir(path.join(dir, 'Library', 'Preferences'))).toBe(true);
    expect(gone(path.join(dir, 'Library', 'Preferences', 'com.apple.security.plist'))).toBe(true);
    expect(fs.readlinkSync(path.join(dir, 'Library', 'Preferences', 'p'))).toBe(path.join(realHome, 'Library', 'Preferences', 'p'));
  });

  it('a real home with no .gemini still gives the account a real, empty .gemini', () => {
    fs.rmSync(path.join(realHome, '.gemini'), { recursive: true });
    refreshAgyAccountHome({ dir, realHome });
    expect(isRealDir(path.join(dir, '.gemini'))).toBe(true);
    expect(fs.readdirSync(path.join(dir, '.gemini'))).toEqual([]);
  });

  it('the files that the sign-in writes into the empty .gemini stay at the next start', () => {
    refreshAgyAccountHome({ dir, realHome });
    fs.writeFileSync(path.join(dir, '.gemini', 'second-login.json'), 'second login');
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readFileSync(path.join(dir, '.gemini', 'second-login.json'), 'utf8')).toBe('second login');
    expect(fs.readdirSync(path.join(dir, '.gemini'))).toEqual(['second-login.json']);
  });

  it('links that an earlier list made in .gemini go when the list is empty again; the real .gemini keeps its files', () => {
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'] });
    expect(isLink(path.join(dir, '.gemini', 'GEMINI.md'))).toBe(true);
    refreshAgyAccountHome({ dir, realHome, loginFiles: [] });
    expect(fs.readdirSync(path.join(dir, '.gemini'))).toEqual([]);
    expect(fs.readFileSync(path.join(realHome, '.gemini', 'GEMINI.md'), 'utf8')).toBe('rules');
    expect(fs.readFileSync(path.join(realHome, '.gemini', 'login.json'), 'utf8')).toBe('first login');
  });

  // Review A7 (4.22.0): the clean-up removes only the links that the mirror made (a link to the matching
  // entry below the real folder). A link that agy made in its own .gemini stays.
  it('links that agy made in the account .gemini stay at the next start; a mirror link (or one that reaches the real .gemini file) goes', () => {
    refreshAgyAccountHome({ dir, realHome });
    const cliDir = path.join(dir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(cliDir, 'v1'), { recursive: true });
    fs.symlinkSync('v1', path.join(cliDir, 'current')); // relative, as a CLI makes it
    fs.symlinkSync(path.join(cliDir, 'v1'), path.join(dir, '.gemini', 'latest')); // absolute, inside the account
    fs.symlinkSync(path.join(realHome, '.gemini', 'GEMINI.md'), path.join(dir, '.gemini', 'GEMINI.md')); // a mirror link
    fs.symlinkSync(path.join('..', '..', '..', '..', 'home', '.gemini', 'login.json'), path.join(dir, '.gemini', 'login.json')); // reaches the first login
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readlinkSync(path.join(cliDir, 'current'))).toBe('v1');
    expect(fs.readlinkSync(path.join(dir, '.gemini', 'latest'))).toBe(path.join(cliDir, 'v1'));
    expect(gone(path.join(dir, '.gemini', 'GEMINI.md'))).toBe(true);
    expect(gone(path.join(dir, '.gemini', 'login.json'))).toBe(true);
    expect(fs.readFileSync(path.join(realHome, '.gemini', 'login.json'), 'utf8')).toBe('first login');
  });

  it('a link that agy made at the top of the account folder, or a dead one of its own, stays', () => {
    refreshAgyAccountHome({ dir, realHome });
    fs.writeFileSync(path.join(dir, 'own.txt'), 'own');
    fs.symlinkSync('own.txt', path.join(dir, 'own-link'));
    fs.symlinkSync(path.join(root, 'nowhere'), path.join(dir, 'dead-own'));
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readlinkSync(path.join(dir, 'own-link'))).toBe('own.txt');
    expect(fs.readlinkSync(path.join(dir, 'dead-own'))).toBe(path.join(root, 'nowhere'));
  });

  it('a link at .gemini (an old or a planted one) becomes a real folder; the real .gemini is untouched', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.join(realHome, '.gemini'), path.join(dir, '.gemini'));
    refreshAgyAccountHome({ dir, realHome });
    expect(isRealDir(path.join(dir, '.gemini'))).toBe(true);
    expect(fs.readdirSync(path.join(dir, '.gemini'))).toEqual([]);
    expect(fs.readdirSync(path.join(realHome, '.gemini')).sort()).toEqual(['GEMINI.md', 'login.json']);
  });
});

describe('refreshAgyAccountHome with a list of login files (a later result of Task 11)', () => {
  it('outcome K', () => {
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'], linkKeychains: false });
    expect(isLink(path.join(dir, '.zshrc'))).toBe(true);
    expect(isRealDir(path.join(dir, '.gemini'))).toBe(true);
    expect(fs.readlinkSync(path.join(dir, '.gemini', 'GEMINI.md'))).toBe(path.join(realHome, '.gemini', 'GEMINI.md'));
    expect(gone(path.join(dir, '.gemini', 'login.json'))).toBe(true);
    expect(isRealDir(path.join(dir, 'Library'))).toBe(true);
    // Preferences is a real folder of links (its com.apple.security.plist is a hole, review A11a).
    expect(isRealDir(path.join(dir, 'Library', 'Preferences'))).toBe(true);
    expect(isLink(path.join(dir, 'Library', 'Preferences', 'p'))).toBe(true);
    expect(gone(path.join(dir, 'Library', 'Keychains'))).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('outcome N', () => {
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'], linkKeychains: true });
    expect(fs.readlinkSync(path.join(dir, 'Library'))).toBe(path.join(realHome, 'Library'));
    expect(gone(path.join(dir, '.gemini', 'login.json'))).toBe(true);
  });

  it('a login file inside a folder of .gemini keeps that folder real, with its other entries linked', () => {
    fs.mkdirSync(path.join(realHome, '.gemini', 'auth'));
    fs.writeFileSync(path.join(realHome, '.gemini', 'auth', 'token.json'), 'first token');
    fs.writeFileSync(path.join(realHome, '.gemini', 'auth', 'readme.txt'), 'readme');
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['auth/token.json'] });
    expect(isRealDir(path.join(dir, '.gemini', 'auth'))).toBe(true);
    expect(isLink(path.join(dir, '.gemini', 'auth', 'readme.txt'))).toBe(true);
    expect(gone(path.join(dir, '.gemini', 'auth', 'token.json'))).toBe(true);
    // login.json is not in this list, so it is linked: the list decides alone.
    expect(isLink(path.join(dir, '.gemini', 'login.json'))).toBe(true);
  });

  it('a keychain that the sign-in made in the account folder stays', () => {
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'], linkKeychains: false });
    fs.mkdirSync(path.join(dir, 'Library', 'Keychains'));
    fs.writeFileSync(path.join(dir, 'Library', 'Keychains', 'k'), 'second keychain');
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'], linkKeychains: false });
    expect(fs.readFileSync(path.join(dir, 'Library', 'Keychains', 'k'), 'utf8')).toBe('second keychain');
    expect(fs.readFileSync(path.join(realHome, 'Library', 'Keychains', 'login.keychain-db'), 'utf8')).toBe('keychain');
  });

  it('a login file that the sign-in wrote into the account .gemini is never replaced by a link', () => {
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'] });
    fs.writeFileSync(path.join(dir, '.gemini', 'login.json'), 'second login');
    refreshAgyAccountHome({ dir, realHome, loginFiles: ['login.json'] });
    expect(isLink(path.join(dir, '.gemini', 'login.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.gemini', 'login.json'), 'utf8')).toBe('second login');
    expect(fs.readFileSync(path.join(realHome, '.gemini', 'login.json'), 'utf8')).toBe('first login');
  });
});

describe('refreshAgyAccountHome: the real home changes between two starts (Review Focus 1)', () => {
  it('a new dotfile is linked, a deleted folder loses its link, a file that agy wrote stays', () => {
    refreshAgyAccountHome({ dir, realHome });
    fs.writeFileSync(path.join(realHome, '.newrc'), 'n');
    fs.mkdirSync(path.join(realHome, 'Projects'));
    refreshAgyAccountHome({ dir, realHome });
    expect(isLink(path.join(dir, 'Projects'))).toBe(true);
    fs.rmSync(path.join(realHome, 'Projects'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agy-state'), 'written by agy');
    fs.writeFileSync(path.join(dir, 'Library', 'agy-cache'), 'cache');
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readlinkSync(path.join(dir, '.newrc'))).toBe(path.join(realHome, '.newrc'));
    expect(gone(path.join(dir, 'Projects'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.agy-state'), 'utf8')).toBe('written by agy');
    expect(fs.readFileSync(path.join(dir, 'Library', 'agy-cache'), 'utf8')).toBe('cache');
    expect(fs.readFileSync(path.join(realHome, '.zshrc'), 'utf8')).toBe('z');
  });

  it('a real file in place of a dotfile link is never replaced', () => {
    refreshAgyAccountHome({ dir, realHome });
    fs.unlinkSync(path.join(dir, '.zshrc'));
    fs.writeFileSync(path.join(dir, '.zshrc'), 'agy wrote its own');
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readFileSync(path.join(dir, '.zshrc'), 'utf8')).toBe('agy wrote its own');
    expect(fs.readFileSync(path.join(realHome, '.zshrc'), 'utf8')).toBe('z');
  });

  it('the data dir inside the real home is linked, not mirrored (no loop)', () => {
    const inside = path.join(realHome, '.dispatch', 'agy-accounts', 'a3');
    refreshAgyAccountHome({ dir: inside, realHome });
    expect(fs.readlinkSync(path.join(inside, '.zshrc'))).toBe(path.join(realHome, '.zshrc'));
    expect(gone(path.join(inside, '.dispatch')) || isLink(path.join(inside, '.dispatch'))).toBe(true);
    refreshAgyAccountHome({ dir: inside, realHome });
    expect(fs.readdirSync(path.join(realHome, '.dispatch', 'agy-accounts'))).toEqual(['a3']);
  });

  it('an account folder that is a link is never written through', () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(elsewhere, dir);
    refreshAgyAccountHome({ dir, realHome });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});
