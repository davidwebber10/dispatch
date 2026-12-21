import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountsStore, CLI_ACCOUNT_ID, parseCodexAuth, genericClaudeSignInTarget } from './accounts.js';
import { ACCOUNT_PROVIDER_SPECS } from '../providers/account-providers.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('AccountsStore', () => {
  it('starts with the CLI login as the only account of each harness, and as the default', () => {
    const a = new AccountsStore(dir);
    const v = a.view();
    expect(v.claude.map((x) => x.id)).toEqual([CLI_ACCOUNT_ID]);
    expect(v.codex.map((x) => x.id)).toEqual([CLI_ACCOUNT_ID]);
    expect(v.grok.map((x) => x.id)).toEqual([CLI_ACCOUNT_ID]);
    expect(v.agy.map((x) => x.id)).toEqual([CLI_ACCOUNT_ID]);
    expect(v.defaults).toEqual({ claude: 'cli', codex: 'cli', grok: 'cli', agy: 'cli' });
    expect(a.spawnEnv('claude-code', {})).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: '' });
    expect(a.spawnEnv('codex', {})).toEqual({});
    expect(a.spawnEnv('shell', {})).toEqual({});
    expect(a.spawnEnv('grok', {})).toEqual({});
    expect(a.spawnEnv('antigravity', {})).toEqual({});
    expect(a.spawnEnv('opencode', {})).toEqual({});
  });

  it('reads an accounts.json of 4.21, which has no grok and no agy', () => {
    const c1 = path.join(dir, 'codex-accounts', 'c1');
    fs.mkdirSync(c1, { recursive: true });
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ claude: [], codex: [{ id: 'c1', label: 'Biz', dir: c1, addedAt: '2026-11-07' }], defaults: { codex: 'c1' } }));
    const a = new AccountsStore(dir);
    expect(a.view().grok.map((x) => x.id)).toEqual(['cli']);
    expect(a.view().agy.map((x) => x.id)).toEqual(['cli']);
    expect(a.defaultId('codex')).toBe('c1');
  });

  it.each(['codex', 'grok', 'agy'] as const)('a %s account is a folder under the data dir; default, rename and remove work', (p) => {
    const a = new AccountsStore(dir);
    const acc = a.addFolderAccount(p, 'Work');
    expect(acc.dir).toBe(path.join(dir, ACCOUNT_PROVIDER_SPECS[p].folder!, acc.id));
    expect(fs.statSync(acc.dir).isDirectory()).toBe(true);
    expect(a.accountDir(p, acc.id)).toBe(acc.dir);
    expect(a.view()[p].map((x) => x.kind)).toEqual(['cli', 'folder']);
    a.setDefault(p, acc.id);
    a.rename(p, acc.id, 'Team');
    const b = new AccountsStore(dir);
    expect(b.view()[p][1].label).toBe('Team');
    expect(b.defaultId(p)).toBe(acc.id);
    expect(b.remove(p, acc.id)).toEqual({});
    expect(fs.existsSync(acc.dir)).toBe(false);
    expect(b.defaultId(p)).toBe('cli');
  });

  it('an added folder account takes the stock name of its provider when it has none', () => {
    const a = new AccountsStore(dir);
    expect(a.addFolderAccount('grok', '  ').label).toBe('Grok account');
    expect(a.addFolderAccount('agy', '').label).toBe('Antigravity account');
  });

  it('a pinned account that is gone runs on the default', () => {
    const a = new AccountsStore(dir);
    expect(a.spawnEnv('codex', { accountId: 'gone' })).toEqual({});
  });

  // Spec 2026-11-23, section 4: the page must tell a saved sign-in (no claude.ai connectors) from the others.
  it('the view says what kind of login each Claude account is', () => {
    const a = new AccountsStore(dir);
    a.addClaude({ token: 'tok-team', label: 'Team' });
    a.upsertClaudeConfigDir({ id: 'box', label: 'Box', configDir: path.join(dir, 'cfg') });
    expect(a.view().claude.map((x) => [x.label, x.kind])).toEqual([['CLI login (this computer)', 'cli'], ['Team', 'saved'], ['Box', 'folder']]);
    expect(a.view().codex.map((x) => x.kind)).toEqual(['cli']);
  });

  // Spec 2026-11-23, section 3: where a sign-in with no account of its own lands.
  it('a generic sign-in replaces the token of a token default, and makes a dated new account when the default is the CLI login', () => {
    const a = new AccountsStore(dir);
    const when = new Date(2026, 10, 23, 15, 0);
    expect(genericClaudeSignInTarget(a, when)).toEqual({ label: 'Dispatch login, Nov 23' });
    const team = a.addClaude({ token: 'tok-team', label: 'Team' });
    expect(genericClaudeSignInTarget(a, when)).toEqual({ label: 'Dispatch login, Nov 23' }); // an added account that is not the default changes nothing
    a.setDefault('claude', team.id);
    expect(genericClaudeSignInTarget(a, when)).toEqual({ label: 'Team', accountId: team.id });
  });

  // Issue #185: on an install that already has an account store, a saved token that appears later
  // (a sign-in in the app wrote the old single-login file) must not move new threads to it.
  it('a saved Claude login that appears on an install with an account store becomes an account, never the default', () => {
    new AccountsStore(dir).addClaude({ token: 'tok-team', label: 'Team' }); // the store exists; no default was ever chosen
    const a = new AccountsStore(dir);
    expect(a.defaultId('claude')).toBe('cli');
    a.migrateSavedClaudeToken('tok-late');
    expect(a.view().claude.map((x) => x.id)).toContain('saved');
    expect(a.defaultId('claude')).toBe('cli');
    expect(a.spawnEnv('claude-code', {})).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: '' });
    // The same after a restart: the entry is there, the default is still the CLI login.
    const again = new AccountsStore(dir);
    again.migrateSavedClaudeToken('tok-late');
    expect(again.defaultId('claude')).toBe('cli');
  });

  it('a default the owner chose is never replaced by the saved login', () => {
    const first = new AccountsStore(dir);
    const team = first.addClaude({ token: 'tok-team', label: 'Team' });
    first.setDefault('claude', team.id);
    const a = new AccountsStore(dir);
    a.migrateSavedClaudeToken('tok-late');
    expect(a.defaultId('claude')).toBe(team.id);
  });

  it('an account store with no account in it still counts as an install with a store', () => {
    const first = new AccountsStore(dir);
    first.setDefault('claude', 'cli'); // writes accounts.json
    const a = new AccountsStore(dir);
    a.migrateSavedClaudeToken('tok-late');
    expect(a.defaultId('claude')).toBe('cli');
  });

  // The upgrade from the single-login era: there the saved token was the login of every thread.
  it('migrates the single saved Claude login once, as the default; the token never appears in the view', () => {
    const a = new AccountsStore(dir);
    a.migrateSavedClaudeToken('tok-1');
    a.migrateSavedClaudeToken('tok-1');
    expect(a.view().claude.map((x) => x.id)).toEqual(['cli', 'saved']);
    expect(a.defaultId('claude')).toBe('saved');
    expect(JSON.stringify(a.view())).not.toContain('tok-1');
    expect(a.claudeToken('saved')).toBe('tok-1');
    // A thread with no account of its own runs on the default; one that names `cli` clears the token.
    expect(a.spawnEnv('claude-code', {})).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' });
    expect(a.spawnEnv('claude-code', { accountId: 'cli' })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: '' });
    // The file is private.
    expect(fs.statSync(path.join(dir, 'accounts.json')).mode & 0o777).toBe(0o600);
  });

  it('adds a Claude account, fills its profile, replaces the token of the same account, and removes it', () => {
    const a = new AccountsStore(dir);
    const x = a.addClaude({ token: 'tok-a', label: 'Work' });
    a.updateClaude(x.id, { email: 'me@work.com', accountUuid: 'u-1', plan: 'Max' });
    expect(a.view().claude[1]).toMatchObject({ id: x.id, label: 'Work', email: 'me@work.com', plan: 'Max', isCli: false });
    const again = a.addClaude({ token: 'tok-a2', accountUuid: 'u-1' });
    expect(again.id).toBe(x.id);
    expect(a.claudeToken(x.id)).toBe('tok-a2');
    expect(a.spawnEnv('claude-code', { accountId: x.id })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'tok-a2' });
    a.setDefault('claude', x.id);
    expect(a.defaultId('claude')).toBe(x.id);
    expect(a.remove('claude', x.id)).toEqual({});
    expect(a.defaultId('claude')).toBe('cli');
    expect(() => a.remove('claude', 'cli')).toThrow(/cannot be removed/);
    // The store survives a reload.
    expect(new AccountsStore(dir).view().claude).toHaveLength(1);
  });

  it('a Codex account is a folder used as CODEX_HOME, also for its sign-in thread; removing it deletes the folder', () => {
    const a = new AccountsStore(dir);
    const c = a.addCodex('Personal');
    expect(fs.statSync(c.dir).isDirectory()).toBe(true);
    expect(a.codexSignedIn(c.id)).toBe(false);
    fs.writeFileSync(path.join(c.dir, 'auth.json'), '{}');
    expect(a.codexSignedIn(c.id)).toBe(true);
    expect(a.spawnEnv('codex', { accountId: c.id })).toEqual({ CODEX_HOME: c.dir });
    expect(a.spawnEnv('shell', { signIn: 'codex', accountId: c.id })).toEqual({ CODEX_HOME: c.dir });
    expect(a.spawnEnv('codex', { accountId: 'nope' })).toEqual({}); // unknown → the default (cli)
    a.remove('codex', c.id);
    expect(fs.existsSync(c.dir)).toBe(false);
  });

  // Plan 2026-12-08 Task 9 (Grok outcome A): the account folder holds its own auth.json, and
  // GROK_AUTH_PATH points the CLI at it. Config, plugins and sessions stay in the one Grok home.
  it('a Grok account runs a thread, and its sign-in thread, on its own login file', () => {
    const a = new AccountsStore(dir);
    const g = a.addFolderAccount('grok', 'Second');
    const env = { GROK_AUTH_PATH: path.join(g.dir, 'auth.json'), GROK_HOME: path.join(g.dir, 'grok-home') };
    expect(a.spawnEnv('grok', { accountId: g.id })).toEqual(env);
    expect(a.spawnEnv('shell', { signIn: 'grok', accountId: g.id })).toEqual(env);
    expect(a.spawnEnv('grok', {})).toEqual({});
    expect(a.spawnEnv('grok', { accountId: 'cli' })).toEqual({});
    expect(a.signedIn('grok', g.id)).toBe(false);
    fs.writeFileSync(path.join(g.dir, 'auth.json'), '{}');
    expect(a.signedIn('grok', g.id)).toBe(true);
  });

  it('a Grok account whose folder was deleted by hand still names its path', () => {
    const a = new AccountsStore(dir);
    const g = a.addFolderAccount('grok', 'Second');
    const env = { GROK_AUTH_PATH: path.join(g.dir, 'auth.json'), GROK_HOME: path.join(g.dir, 'grok-home') };
    fs.rmSync(g.dir, { recursive: true });
    // The CLI then says "not authenticated"; the thread never runs on the first login.
    expect(a.spawnEnv('grok', { accountId: g.id })).toEqual(env);
    expect(a.signedIn('grok', g.id)).toBe(false);
  });

  it('a Grok account that is the default runs a thread that names no account', () => {
    const a = new AccountsStore(dir);
    const g = a.addFolderAccount('grok', 'Second');
    a.setDefault('grok', g.id);
    expect(a.spawnEnv('grok', {})).toEqual({ GROK_AUTH_PATH: path.join(g.dir, 'auth.json'), GROK_HOME: path.join(g.dir, 'grok-home') });
    expect(a.spawnEnv('grok', { accountId: 'cli' })).toEqual({});
  });

  it('tells listeners about every change', () => {
    const a = new AccountsStore(dir);
    let n = 0;
    a.onChange(() => { n++; });
    a.addCodex('x');
    a.setDefault('codex', a.view().codex[1].id);
    expect(n).toBe(2);
  });
});

describe('AccountsStore names and identities (2026-11-06)', () => {
  it('renames an added account and the CLI login; an empty name restores the CLI stock name; survives a reload', () => {
    const a = new AccountsStore(dir);
    const w = a.addClaude({ token: 'tok-w', label: 'Work' });
    a.rename('claude', w.id, '  Side  ');
    a.rename('claude', 'cli', 'Laptop');
    a.rename('codex', 'cli', 'Laptop Codex');
    const b = new AccountsStore(dir);
    expect(b.view().claude.map((x) => x.label)).toEqual(['Laptop', 'Side']);
    expect(b.view().codex[0].label).toBe('Laptop Codex');
    b.rename('claude', 'cli', '');
    expect(b.view().claude[0].label).toBe('CLI login (this computer)');
    expect(() => b.rename('claude', w.id, '')).toThrow(/name/);
    expect(() => b.rename('codex', 'nope', 'x')).toThrow(/unknown/);
  });

  it('reads the email and plan out of a Codex auth.json id token', () => {
    const payload = Buffer.from(JSON.stringify({ email: 'me@x.y', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } })).toString('base64url');
    const text = JSON.stringify({ tokens: { id_token: `h.${payload}.s`, access_token: 'a' } });
    expect(parseCodexAuth(text)).toEqual({ email: 'me@x.y', plan: 'Pro' });
    expect(parseCodexAuth(JSON.stringify({ OPENAI_API_KEY: 'k' }))).toBeNull();
    expect(parseCodexAuth('not json')).toBeNull();
    const a = new AccountsStore(dir);
    const c = a.addCodex('Second');
    expect(a.codexIdentity(c.id)).toBeNull();
    fs.writeFileSync(path.join(a.codexHome(c.id)!, 'auth.json'), text);
    expect(a.codexIdentity(c.id)).toEqual({ email: 'me@x.y', plan: 'Pro' });
  });
});

describe('adoptClaudeLoginToken — signing an existing Claude account in again (2026-11-07)', () => {
  it('a fresh token for the SAME Claude account replaces the expired one; no duplicate account', async () => {
    const { adoptClaudeLoginToken } = await import('./accounts.js');
    const a = new AccountsStore(dir);
    const first = a.addClaude({ token: 'old-tok', label: 'Work', accountUuid: 'uuid-1', email: 'w@x.y' });
    const profile = async () => ({ email: 'w@x.y', accountUuid: 'uuid-1', plan: 'max' });
    const got = await adoptClaudeLoginToken(a, 'new-tok', 'Work', profile);
    expect(got.id).toBe(first.id);
    expect(a.view().claude.map((x) => x.id)).toEqual(['cli', first.id]);
    expect(a.claudeToken(first.id)).toBe('new-tok');
  });

  it('a token for a new Claude account adds it, named by the label or the email', async () => {
    const { adoptClaudeLoginToken } = await import('./accounts.js');
    const a = new AccountsStore(dir);
    const got = await adoptClaudeLoginToken(a, 'tok-2', '', async () => ({ email: 'p@x.y', accountUuid: 'uuid-2' }));
    expect(got.label).toBe('p@x.y');
    expect(a.view().claude).toHaveLength(2);
  });

  it('no profile (offline): still adds the account under the label', async () => {
    const { adoptClaudeLoginToken } = await import('./accounts.js');
    const a = new AccountsStore(dir);
    const got = await adoptClaudeLoginToken(a, 'tok-3', 'Home', async () => null);
    expect(got.label).toBe('Home');
    expect(a.claudeToken(got.id)).toBe('tok-3');
  });
});

// W1-H (2026-11-09): what each Claude sign-in can do for the usage figures rides on the public view.
describe('usageAccess in the public view (W1-H)', () => {
  it('the public view carries usageAccess and no token', () => {
    const a = new AccountsStore(dir);
    const w = a.addClaude({ token: 'sk-ant-oat01-SECRET', label: 'Work' });
    expect(a.view().claude.every((x) => !('usageAccess' in x))).toBe(true); // no source yet: no field
    a.setUsageAccessSource((id) => (id === w.id ? { state: 'not-available', lastOkAt: null } : id === 'cli' ? { state: 'rate-limited', lastOkAt: 1_700_000_000_000 } : null));
    const v = a.view();
    expect(v.claude.find((x) => x.id === w.id)!.usageAccess).toEqual({ state: 'not-available', lastOkAt: null });
    expect(v.claude.find((x) => x.id === 'cli')!.usageAccess).toEqual({ state: 'rate-limited', lastOkAt: 1_700_000_000_000 });
    expect(v.codex.every((x) => !('usageAccess' in x))).toBe(true); // Claude only
    const wire = JSON.stringify(v);
    expect(wire).not.toContain('SECRET');
    expect(wire).not.toContain('token');
    // The stamp names a token without holding it, and changes when the token does.
    const stamp = a.claudeTokenStamp(w.id)!;
    expect(stamp).toMatch(/^[0-9a-f]{12}$/);
    expect('sk-ant-oat01-SECRET').not.toContain(stamp);
    a.addClaude({ token: 'sk-ant-oat01-SECRET', label: 'Work' }); // the same token: the same stamp
    expect(a.claudeTokenStamp(w.id)).toBe(stamp);
    expect(a.claudeTokenStamp('cli')).toBeNull();
    expect(a.claudeTokenStamp('nope')).toBeNull();
  });

  it('"Sign in again" for an account id replaces that account\'s token in place, also when no profile can be read', async () => {
    const { adoptClaudeLoginToken } = await import('./accounts.js');
    const a = new AccountsStore(dir);
    // A `claude setup-token` token cannot read the profile, so the account holds no Claude account id to match by.
    const w = a.addClaude({ token: 'old-tok', label: 'Work' });
    const before = a.claudeTokenStamp(w.id);
    const got = await adoptClaudeLoginToken(a, 'new-tok', 'ignored', async () => null, w.id);
    expect(got.id).toBe(w.id);
    expect(a.view().claude.map((x) => [x.id, x.label])).toEqual([['cli', 'CLI login (this computer)'], [w.id, 'Work']]); // no duplicate, the name stays
    expect(a.claudeToken(w.id)).toBe('new-tok');
    expect(a.claudeTokenStamp(w.id)).not.toBe(before);
    // An id that is gone (removed meanwhile) or the CLI login: the token is added as an account, as before.
    const other = await adoptClaudeLoginToken(a, 'tok-9', 'Side', async () => null, 'gone');
    expect(other.id).not.toBe(w.id);
    expect(a.view().claude).toHaveLength(3);
  });

  it('"Check again" reaches whoever listens (the gauge)', () => {
    const a = new AccountsStore(dir);
    const asked: string[] = [];
    a.checkUsage('w1'); // no listener: nothing happens
    a.onCheckUsage((id) => asked.push(id));
    a.checkUsage('w1');
    expect(asked).toEqual(['w1']);
  });
});

// Plan 2026-12-08 Task 13: an Antigravity account is a home folder; HOME points `agy` at it.
// A fake real home in a temp folder: `.zshrc` (text `z`), `.gemini`, `Library/Keychains/k` and
// `Library/Preferences/p`. Every check of a removal looks at the real home afterwards.
describe('Antigravity accounts (plan Task 13)', () => {
  let realHome: string;
  let data: string;
  beforeEach(() => {
    realHome = path.join(dir, 'home');
    data = path.join(dir, 'data');
    fs.mkdirSync(path.join(realHome, 'Library', 'Keychains'), { recursive: true });
    fs.mkdirSync(path.join(realHome, 'Library', 'Preferences'), { recursive: true });
    fs.mkdirSync(path.join(realHome, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(realHome, 'Projects', 'app'), { recursive: true });
    fs.writeFileSync(path.join(realHome, '.zshrc'), 'z');
    fs.writeFileSync(path.join(realHome, 'Library', 'Keychains', 'k'), 'keychain');
    fs.writeFileSync(path.join(realHome, 'Library', 'Preferences', 'p'), 'pref');
    fs.writeFileSync(path.join(realHome, '.gemini', 'GEMINI.md'), 'rules');
    fs.writeFileSync(path.join(realHome, 'Projects', 'app', 'main.ts'), 'code');
  });
  /** Every file of the real home with its content: the removal must leave it exactly so. */
  const realFiles = () => {
    const out: Record<string, string> = {};
    const walk = (d: string) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const s = fs.lstatSync(p); if (s.isDirectory()) walk(p); else out[path.relative(realHome, p)] = s.isSymbolicLink() ? `link:${fs.readlinkSync(p)}` : fs.readFileSync(p, 'utf8'); } };
    walk(realHome);
    return out;
  };

  it('an Antigravity account runs a thread with HOME set to its folder, and prepare builds the links', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    expect(a.spawnEnv('antigravity', { accountId: g.id })).toEqual({ HOME: g.dir });
    expect(a.spawnEnv('shell', { signIn: 'agy', accountId: g.id })).toEqual({ HOME: g.dir });
    expect(a.spawnEnv('antigravity', {})).toEqual({});
    a.prepare('antigravity', { accountId: g.id });
    expect(fs.readlinkSync(path.join(g.dir, '.zshrc'))).toBe(path.join(realHome, '.zshrc'));
    expect(fs.lstatSync(path.join(g.dir, 'Library')).isSymbolicLink()).toBe(false);
    expect(() => fs.lstatSync(path.join(g.dir, 'Library', 'Keychains'))).toThrow();
    expect(fs.readdirSync(path.join(g.dir, '.gemini'))).toEqual([]);
    expect(() => a.prepare('antigravity', {})).not.toThrow();
    expect(() => a.prepare('codex', { accountId: 'x' })).not.toThrow();
    expect(() => a.prepare('antigravity', { accountId: 'gone' })).not.toThrow();
    expect(() => a.prepare('opencode', null)).not.toThrow();
  });

  it('prepare builds the home of the default account, and of the sign-in thread of an account', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    a.prepare('shell', { signIn: 'agy', accountId: g.id });
    expect(fs.lstatSync(path.join(g.dir, '.zshrc')).isSymbolicLink()).toBe(true);
    const h = a.addFolderAccount('agy', 'Third');
    a.setDefault('agy', h.id);
    a.prepare('antigravity', {});
    expect(fs.lstatSync(path.join(h.dir, '.zshrc')).isSymbolicLink()).toBe(true);
    // threadEnv: the home first, then the environment.
    const k = a.addFolderAccount('agy', 'Fourth');
    expect(a.threadEnv('antigravity', { accountId: k.id })).toEqual({ HOME: k.dir });
    expect(fs.lstatSync(path.join(k.dir, '.zshrc')).isSymbolicLink()).toBe(true);
  });

  it('prepare does nothing for a Codex or Claude account, nor for the CLI login; a Grok account gets only its Grok home', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('grok', 'G');
    const c = a.addFolderAccount('codex', 'C');
    a.prepare('grok', { accountId: g.id });
    a.prepare('codex', { accountId: c.id });
    a.prepare('antigravity', { accountId: 'cli' });
    a.prepare('grok', { accountId: 'cli' });
    // Review A2: the Grok account's GROK_HOME, a mirror of ~/.grok with no auth.json.
    expect(fs.readdirSync(g.dir)).toEqual(['grok-home']);
    expect(fs.readdirSync(c.dir)).toEqual([]);
  });

  // Review Focus 2.
  it('removing an Antigravity account deletes its folder and no file of the real home', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    a.prepare('antigravity', { accountId: g.id });
    // What a real account folder holds after use: links to files and to folders of the real home, a
    // real Library with links, the account's own login in .gemini, and a keychain the sign-in made.
    fs.writeFileSync(path.join(g.dir, '.gemini', 'login.json'), 'second login');
    fs.mkdirSync(path.join(g.dir, 'Library', 'Keychains'));
    fs.writeFileSync(path.join(g.dir, 'Library', 'Keychains', 'second.keychain-db'), 'second');
    expect(fs.lstatSync(path.join(g.dir, 'Projects')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(g.dir, 'Library', 'Preferences', 'p')).isSymbolicLink()).toBe(true);
    const before = realFiles();
    expect(a.remove('agy', g.id)).toBeTruthy();
    expect(fs.existsSync(g.dir)).toBe(false);
    expect(realFiles()).toEqual(before);
    expect(fs.readFileSync(path.join(realHome, '.zshrc'), 'utf8')).toBe('z');
    expect(fs.existsSync(path.join(realHome, 'Library', 'Keychains', 'k'))).toBe(true);
    expect(fs.readFileSync(path.join(realHome, 'Projects', 'app', 'main.ts'), 'utf8')).toBe('code');
  });

  // Review A4 (4.22.0): a thread on the account has HOME=<account folder>. What it wrote there is the
  // owner's work, not the account's: Remove moves it to <dataDir>/removed-accounts/, then deletes the rest.
  it('Remove keeps the files that threads wrote in the account home, and only those (review A4)', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    a.prepare('antigravity', { accountId: g.id });
    // What threads did: a new file (exists only in the account), a temp file + rename over the ~/.zshrc
    // link (the link becomes a real file), a new real folder, a new app folder below Library, and a
    // write THROUGH a link (that lands in the real home, which is the thread's own business).
    fs.writeFileSync(path.join(g.dir, 'report.md'), 'important');
    fs.writeFileSync(path.join(g.dir, '.zshrc.tmp'), 'z\nexport PATH=/new');
    fs.renameSync(path.join(g.dir, '.zshrc.tmp'), path.join(g.dir, '.zshrc'));
    fs.mkdirSync(path.join(g.dir, 'notes'));
    fs.writeFileSync(path.join(g.dir, 'notes', 'n.txt'), 'note');
    fs.mkdirSync(path.join(g.dir, 'Library', 'NewApp'));
    fs.writeFileSync(path.join(g.dir, 'Library', 'NewApp', 'state.json'), '{}');
    fs.writeFileSync(path.join(g.dir, 'Projects', 'app', 'new.ts'), 'through the link');
    // The account's own login: never kept.
    fs.writeFileSync(path.join(g.dir, '.gemini', 'login.json'), 'second login');
    fs.mkdirSync(path.join(g.dir, 'Library', 'Keychains'));
    fs.writeFileSync(path.join(g.dir, 'Library', 'Keychains', 'second.keychain-db'), 'second');
    const before = realFiles();
    const r = a.remove('agy', g.id);
    expect(r).toBeTruthy();
    const kept = (r as { kept?: { dir: string; count: number } }).kept!;
    expect(path.dirname(kept.dir)).toBe(path.join(data, 'removed-accounts'));
    expect(path.basename(kept.dir)).toMatch(new RegExp(`^agy-${g.id}-\\d{8}-\\d{6}$`));
    expect(kept.count).toBe(4);
    const keptFiles: Record<string, string> = {};
    const walk = (d: string) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const st = fs.lstatSync(p); if (st.isDirectory()) walk(p); else keptFiles[path.relative(kept.dir, p)] = st.isSymbolicLink() ? 'link' : fs.readFileSync(p, 'utf8'); } };
    walk(kept.dir);
    expect(keptFiles).toEqual({
      'report.md': 'important',
      '.zshrc': 'z\nexport PATH=/new',
      [path.join('notes', 'n.txt')]: 'note',
      [path.join('Library', 'NewApp', 'state.json')]: '{}',
    });
    expect(fs.existsSync(g.dir)).toBe(false);
    // The real home: byte for byte as it was before the removal.
    expect(realFiles()).toEqual(before);
  });

  it('Remove with nothing that threads wrote keeps nothing and makes no folder', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    a.prepare('antigravity', { accountId: g.id });
    fs.writeFileSync(path.join(g.dir, '.gemini', 'login.json'), 'second login');
    expect(a.remove('agy', g.id)).toEqual({});
    expect(fs.existsSync(path.join(data, 'removed-accounts'))).toBe(false);
  });

  it('an account folder that is a link: removing the account removes the row only (review A5)', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'Second');
    fs.rmSync(g.dir, { recursive: true });
    fs.symlinkSync(realHome, g.dir); // planted, or left by a broken tool
    const before = realFiles();
    expect(a.remove('agy', g.id)).toBeTruthy();
    expect(a.has('agy', g.id)).toBe(false);
    expect(fs.readlinkSync(g.dir)).toBe(realHome);
    expect(realFiles()).toEqual(before);
  });

  // Review A5 (4.22.0): a hand-edited row. The checks use the resolved folder, and the folder must be a
  // real folder directly in <dataDir>/agy-accounts; else prepare and remove act on the row only.
  const snapshot = (d: string) => {
    const out: string[] = [];
    const walk = (x: string) => { for (const n of fs.readdirSync(x).sort()) { const p = path.join(x, n); const st = fs.lstatSync(p); out.push(`${path.relative(d, p)}:${st.isSymbolicLink() ? 'L' : st.isDirectory() ? 'D' : fs.readFileSync(p, 'utf8')}`); if (st.isDirectory() && !st.isSymbolicLink()) walk(p); } };
    walk(d);
    return out;
  };
  const editRows = (edit: (j: any) => void) => {
    const file = path.join(data, 'accounts.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(j);
    fs.writeFileSync(file, JSON.stringify(j));
    return new AccountsStore(data, realHome);
  };

  it('a row whose dir ends with "/" and whose folder is a link to another folder: prepare and remove leave that folder as it was', () => {
    const victim = path.join(dir, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'B');
    fs.rmSync(g.dir, { recursive: true });
    fs.symlinkSync(victim, g.dir);
    const b = editRows((j) => { j.agy.find((x: any) => x.id === g.id).dir = `${g.dir}/`; });
    const before = snapshot(victim);
    b.prepare('antigravity', { accountId: g.id });
    expect(snapshot(victim)).toEqual(before);
    b.remove('agy', g.id);
    expect(snapshot(victim)).toEqual(before);
    expect(b.has('agy', g.id)).toBe(false);
  });

  it('a row that names a folder outside the data dir (…/agy-accounts/<id> elsewhere): prepare and remove leave it as it was', () => {
    const out = path.join(dir, 'elsewhere', 'agy-accounts', 'zz');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'mine.txt'), 'mine');
    new AccountsStore(data, realHome).addFolderAccount('agy', 'A'); // makes accounts.json
    const b = editRows((j) => { j.agy.push({ id: 'zz', label: 'x', dir: out, addedAt: '' }); });
    const before = snapshot(out);
    b.prepare('antigravity', { accountId: 'zz' });
    expect(snapshot(out)).toEqual(before);
    b.remove('agy', 'zz');
    expect(snapshot(out)).toEqual(before);
    expect(b.has('agy', 'zz')).toBe(false);
  });

  it('a row with a relative or untidy dir is read as its resolved path', () => {
    const a = new AccountsStore(data, realHome);
    const g = a.addFolderAccount('agy', 'B');
    const b = editRows((j) => { j.agy.find((x: any) => x.id === g.id).dir = `${g.dir}/./`; });
    expect(b.accountDir('agy', g.id)).toBe(g.dir);
  });

  it('a row whose folder is not an account folder (an edited accounts.json) never deletes that folder', () => {
    const a = new AccountsStore(data, realHome);
    a.addFolderAccount('agy', 'Second');
    const file = path.join(data, 'accounts.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.agy.push({ id: 'evil', label: 'Evil', dir: realHome, addedAt: '2026-12-08' });
    j.codex.push({ id: 'evil2', label: 'Evil', dir: path.join(realHome, 'Projects'), addedAt: '2026-12-08' });
    fs.writeFileSync(file, JSON.stringify(j));
    const b = new AccountsStore(data, realHome);
    const before = realFiles();
    expect(b.remove('agy', 'evil')).toEqual({}); // the row goes; the folder stays
    expect(b.remove('codex', 'evil2')).toEqual({});
    expect(realFiles()).toEqual(before);
    expect(b.has('agy', 'evil')).toBe(false);
  });

  it('prepare never builds a home in a folder that is not an account folder', () => {
    const a = new AccountsStore(data, realHome);
    a.addFolderAccount('agy', 'Second');
    const file = path.join(data, 'accounts.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const odd = path.join(dir, 'odd');
    fs.mkdirSync(odd);
    j.agy.push({ id: 'odd', label: 'Odd', dir: odd, addedAt: '2026-12-08' });
    fs.writeFileSync(file, JSON.stringify(j));
    const b = new AccountsStore(data, realHome);
    b.prepare('antigravity', { accountId: 'odd' });
    expect(fs.readdirSync(odd)).toEqual([]);
  });
});

describe('threadLogin: the account and its env from one answer (plan 2026-12-21, 2.2)', () => {
  it('names exactly the account its env was built for: saved, removed, none saved, and a type with no accounts', () => {
    const a = new AccountsStore(dir);
    const team = a.addClaude({ token: 'tok-team', label: 'Team' }).id;
    const gone = a.addClaude({ token: 'tok-gone', label: 'Gone' }).id;
    a.remove('claude', gone);
    // A saved account.
    expect(a.threadLogin('claude-code', { accountId: team })).toEqual({ accountId: team, env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-team' } });
    // None saved: the default, today the CLI login.
    expect(a.threadLogin('claude-code', {})).toEqual({ accountId: 'cli', env: { CLAUDE_CODE_OAUTH_TOKEN: '' } });
    // A removed account: the default it falls back to, never the removed id.
    expect(a.threadLogin('claude-code', { accountId: gone })).toEqual({ accountId: 'cli', env: { CLAUDE_CODE_OAUTH_TOKEN: '' } });
    a.setDefault('claude', team);
    expect(a.threadLogin('claude-code', { accountId: gone })).toEqual({ accountId: team, env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-team' } });
    expect(a.threadLogin('claude-code', {})).toEqual({ accountId: team, env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-team' } });
    // A type with no accounts.
    expect(a.threadLogin('opencode', { accountId: team })).toEqual({ accountId: null, env: {} });
    expect(a.threadLogin('shell', {})).toEqual({ accountId: null, env: {} });
    // spawnEnv and threadEnv give the same env.
    for (const cfg of [{ accountId: team }, {}, { accountId: gone }]) {
      expect(a.spawnEnv('claude-code', cfg)).toEqual(a.threadLogin('claude-code', cfg).env);
      expect(a.threadEnv('claude-code', cfg)).toEqual(a.threadLogin('claude-code', cfg).env);
    }
  });

  it('a Codex account: its id and its CODEX_HOME', () => {
    const a = new AccountsStore(dir);
    const c = a.addCodex('Work');
    expect(a.threadLogin('codex', { accountId: c.id })).toEqual({ accountId: c.id, env: { CODEX_HOME: c.dir } });
    expect(a.threadLogin('codex', {})).toEqual({ accountId: 'cli', env: {} });
  });
});

describe('updateClaude saves only a change (plan 2026-12-21, 2.5)', () => {
  it('the same value again writes nothing and tells no listener', () => {
    const a = new AccountsStore(dir);
    const id = a.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir: path.join(dir, 'u1'), plan: 'Max_20x' }).id;
    let changes = 0;
    a.onChange(() => { changes += 1; });
    a.updateClaude(id, { plan: 'Ultra' });
    expect(changes).toBe(1);
    const stamp = fs.statSync(path.join(dir, 'accounts.json')).mtimeMs;
    a.updateClaude(id, { plan: 'Ultra' });
    a.updateClaude(id, { plan: '' });
    a.updateClaude('nope', { plan: 'Team' });
    expect(changes).toBe(1);
    expect(fs.statSync(path.join(dir, 'accounts.json')).mtimeMs).toBe(stamp);
    expect(a.claudePlan(id)).toBe('Ultra');
  });
});

describe('loadedWhole and the stock CLI name', () => {
  it('a list read whole, no file at all, and a file with a row that cannot be used', () => {
    expect(new AccountsStore(dir).loadedWhole('claude')).toBe(true); // no file: no added account to miss
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ claude: [{ id: 'a', label: 'A', token: 't' }], codex: [], defaults: {} }));
    expect(new AccountsStore(dir).loadedWhole('claude')).toBe(true);
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ claude: [{ id: 'a', label: 'A', token: 't' }, { id: 'b' }], codex: [], defaults: {} }));
    const partial = new AccountsStore(dir);
    expect(partial.loadedWhole('claude')).toBe(false);
    expect(partial.loadedWhole('codex')).toBe(true);
    fs.writeFileSync(path.join(dir, 'accounts.json'), '{ not json');
    expect(new AccountsStore(dir).loadedWhole('claude')).toBe(false);
  });

  it('a file with no `claude` key holds no added Claude account: loaded whole, so the cleanup does not warn at every boot', () => {
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ codex: [{ id: 'x', label: 'X', dir: path.join(dir, 'x') }], defaults: {} }));
    const a = new AccountsStore(dir);
    expect(a.loadedWhole('claude')).toBe(true);
    expect(a.loadedWhole('grok')).toBe(true);
    expect(a.loadedWhole('codex')).toBe(true);
  });

  it('list() marks the CLI login that still has its stock name', () => {
    const a = new AccountsStore(dir);
    a.addClaude({ token: 't', label: 'Personal Ultra' });
    expect(a.list('claude').map((x) => x.stockLabel ?? false)).toEqual([true, false]);
    a.rename('claude', 'cli', 'Work laptop');
    expect(a.list('claude')[0]).toEqual({ id: 'cli', label: 'Work laptop' });
  });
});
