import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SessionService } from '../../src/sessions/service.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import { clearAccount } from '../../src/sessions/thread-config.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// A thread saves the account it starts on, so a later change of the default account cannot move it
// (follow-up of PR 234). A real AccountsStore in a temp folder; HOME and CODEX_HOME are fake folders.

interface Start { id: string; args: string[]; env: Record<string, string>; accountId?: string }

class FakePty extends EventEmitter {
  starts: Start[] = [];
  live = new Set<string>();
  fail = false;
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { if (this.live.delete(id)) setImmediate(() => this.emit('exit', id, 0)); }
  spawn(id: string, _command: string, args: string[], _dir: string, env: Record<string, string> = {}) {
    if (this.fail) throw new Error('no such command');
    this.starts.push({ id, args, env }); this.live.add(id); return 100;
  }
  setDefaultEnv() {}
}

class FakeStructured extends EventEmitter {
  starts: Start[] = [];
  fail = false;
  unanswered: { content: string; source?: string }[] = [];
  takeUnanswered() { const u = this.unanswered; this.unanswered = []; return u; }
  live = new Set<string>();
  setDefaultEnv() {}
  isAlive(id: string) { return this.live.has(id); }
  spawn(id: string, o: { args: string[]; env?: Record<string, string>; accountId?: string }) {
    if (this.fail) throw new Error('no such command');
    this.starts.push({ id, args: o.args, env: o.env ?? {}, accountId: o.accountId }); this.live.add(id); return 200;
  }
  kill(id: string) { if (this.live.delete(id)) this.emit('exit', id, 0); }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
}

let sandbox: string;
let cliCodexHome: string;
let db: Database.Database;
let pty: FakePty;
let claude: FakeStructured;
let codex: FakeStructured;
let svc: SessionService;
let accounts: AccountsStore;
let work: { id: string; dir: string };
let changedSessions: string[];

const cfg = (id: string) => JSON.parse(terminalsDb.getById(db, id)!.config || '{}') as Record<string, unknown>;
const conversationOf = (id: string) => terminalsDb.getById(db, id)!.external_id;

/** Put a Codex conversation file in the folder of a login, as Codex names it. */
function conversationIn(home: string, id: string, o: { zst?: boolean; archived?: boolean } = {}) {
  const day = o.archived ? path.join(home, 'archived_sessions') : path.join(home, 'sessions', '2026', '12', '16');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-16T10-00-00-${id}.jsonl${o.zst ? '.zst' : ''}`), '{}\n');
}

/** A login folder whose conversations cannot be listed. */
function unreadable(home: string) {
  fs.rmSync(path.join(home, 'sessions'), { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'sessions'), 'not a folder');
}

/** Start again with this accounts.json; null: there is no file, as on a fresh install. */
function useAccountsFile(text: string | null) {
  const data = path.join(sandbox, 'data2');
  fs.mkdirSync(data, { recursive: true });
  if (text !== null) fs.writeFileSync(path.join(data, 'accounts.json'), text);
  accounts = new AccountsStore(data, path.join(sandbox, 'home'));
  svc.setAccountLogin((type, config) => accounts.threadLogin(type, config));
  svc.setAccountDirectory(accounts.directory());
}

/** An older thread: it has a row and a conversation, and no saved account. */
function older(id: string, type: string, config: Record<string, unknown> = {}, externalId: string | null = `conv-${id}`) {
  terminalsDb.create(db, { id, sessionId: 's1', type, label: id, workingDir: path.join(sandbox, 'proj'), externalId: externalId ?? undefined, config });
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-saved-'));
  const home = path.join(sandbox, 'home');
  cliCodexHome = path.join(sandbox, 'cli-codex');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', cliCodexHome);
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  pty = new FakePty();
  claude = new FakeStructured();
  codex = new FakeStructured();
  svc = new SessionService(db, pty as any, path.join(sandbox, 'mcp.json'));
  svc.setStructuredManager(claude as unknown as IStructuredManager);
  svc.registerStructuredManager('codex', codex as unknown as IStructuredManager);
  svc.setStructuredCommandOverride({ command: 'true', args: [] });
  changedSessions = [];
  svc.setTerminalChangedListener((sessionId) => { changedSessions.push(sessionId); });
  accounts = new AccountsStore(path.join(sandbox, 'data'), home);
  svc.setAccountLogin((type, config) => accounts.threadLogin(type, config));
  svc.setAccountDirectory(accounts.directory());
  work = accounts.addFolderAccount('codex', 'Work');
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('a thread saves the account it starts on', () => {
  it.each([
    ['Claude, CLI mode', 'claude-code', {}],
    ['Claude, Pretty mode', 'claude-code', { transport: 'structured' }],
    ['Codex, CLI mode', 'codex', {}],
  ])('%s: the default of that moment, also when it is the CLI login', (_n, type, config) => {
    const t = svc.createTerminal('s1', type as any, 'T', false, undefined, undefined, config);
    expect(t.config).toMatchObject({ accountId: 'cli' });
  });

  it('an added account as the default: saved, and the process starts on it', () => {
    accounts.setDefault('codex', work.id);
    const t = svc.createTerminal('s1', 'codex', 'T');
    expect(t.config).toMatchObject({ accountId: work.id });
    expect(pty.starts[0].env.CODEX_HOME).toBe(work.dir);
  });

  it('a new default does not move the thread when it starts again', () => {
    const second = accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    const c = svc.createTerminal('s1', 'claude-code', 'C');
    const x = svc.createTerminal('s1', 'codex', 'X');
    accounts.setDefault('claude', second.id);
    accounts.setDefault('codex', work.id);
    pty.live.clear();
    svc.relaunchTerminal(c.id);
    svc.relaunchTerminal(x.id);
    const [c2, x2] = pty.starts.slice(-2);
    expect(c2.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(''); // the CLI login, not the new default's token
    expect(x2.env.CODEX_HOME).toBeUndefined();
  });

  it('a picked account stays as picked', () => {
    const t = svc.createTerminal('s1', 'codex', 'T', false, undefined, undefined, { accountId: work.id });
    expect(t.config).toMatchObject({ accountId: work.id });
  });

  it('Codex Pretty runs on the CLI login, so that is saved, whatever the default is', () => {
    accounts.setDefault('codex', work.id);
    const t = svc.createTerminal('s1', 'codex', 'T', false, undefined, undefined, { transport: 'structured' });
    expect(t.config).toMatchObject({ accountId: 'cli' });
  });

  it('a queued thread takes the default of its start, not of the moment it was queued', () => {
    const q = svc.createQueuedTerminal('s1', 'claude-code', 'Q', { transport: 'structured' }, 'later');
    expect(cfg(q.id).accountId).toBeUndefined();
    const second = accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    accounts.setDefault('claude', second.id);
    svc.startQueuedTerminal(q.id);
    expect(cfg(q.id).accountId).toBe(second.id);
    expect(claude.starts[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-token-1');
  });

  it('a headless run saves it too', () => {
    accounts.setDefault('codex', work.id);
    expect(svc.createRunnerTerminal('s1', 'codex', 'R', undefined, 'do it').config).toMatchObject({ accountId: work.id });
  });

  it('a start that fails saves nothing', () => {
    older('t1', 'codex', {}, null);
    pty.fail = true;
    svc.relaunchTerminal('t1');
    expect(cfg('t1').accountId).toBeUndefined();
  });

  it('a thread type with no accounts gets none', () => {
    expect(svc.createTerminal('s1', 'shell', 'S').config ?? {}).not.toHaveProperty('accountId');
  });
});

describe('an older thread with no saved account', () => {
  it.each([
    ['plain', {}],
    ['compressed', { zst: true }],
    ['archived', { zst: true, archived: true }],
  ])('Codex, its conversation is on the CLI login (%s file): it starts there, and that is saved', (_n, file) => {
    conversationIn(cliCodexHome, 'conv-t1', file);
    accounts.setDefault('codex', work.id);
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(pty.starts[0].env.CODEX_HOME).toBeUndefined();
    expect(cfg('t1').accountId).toBe('cli');
    expect(conversationOf('t1')).toBe('conv-t1');
    expect(changedSessions).toContain('s1'); // open windows learn the saved account
  });

  it('Codex, its conversation is on an added account: it starts there, though the default is the CLI login', () => {
    conversationIn(work.dir, 'conv-t1', { zst: true });
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(pty.starts[0].env.CODEX_HOME).toBe(work.dir);
    expect(cfg('t1').accountId).toBe(work.id);
  });

  it.each([
    ['in no login', [] as string[]],
    ['in two logins', ['cli', 'work']],
  ])('Codex, its conversation is %s: no guess, nothing is saved', (_n, where) => {
    if (where.includes('cli')) conversationIn(cliCodexHome, 'conv-t1');
    if (where.includes('work')) conversationIn(work.dir, 'conv-t1');
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(pty.starts).toHaveLength(1);
    expect(cfg('t1').accountId).toBeUndefined();
  });

  it('another conversation whose id ends the same way is not a match', () => {
    conversationIn(work.dir, 'xconv-t1');
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(cfg('t1').accountId).toBeUndefined();
  });

  it('Claude: the conversation does not say which login it ran on, so nothing is saved', () => {
    older('t1', 'claude-code');
    older('t2', 'claude-code', { transport: 'structured' });
    svc.relaunchTerminal('t1');
    svc.ensureStructuredAlive('t2');
    expect(pty.starts).toHaveLength(1);
    expect(claude.starts).toHaveLength(1);
    expect(cfg('t1').accountId).toBeUndefined();
    expect(cfg('t2').accountId).toBeUndefined();
  });

  it('with no conversation yet, it starts a new one on the default, and that is saved', () => {
    older('t1', 'claude-code', {}, null);
    svc.relaunchTerminal('t1');
    expect(cfg('t1').accountId).toBe('cli');
  });
});

describe('Branch uses the account of the source thread', () => {
  it('Claude: the saved account, not the default', () => {
    const second = accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    older('src', 'claude-code', { accountId: second.id });
    const b = svc.branchTerminal('src');
    expect(b.config).toMatchObject({ branchFrom: 'conv-src', accountId: second.id });
    expect(pty.starts[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-token-1');
  });

  it('Codex: the saved account, so the conversation is found', () => {
    older('src', 'codex', { accountId: work.id });
    const b = svc.branchTerminal('src');
    expect(b.config).toMatchObject({ accountId: work.id });
    expect(pty.starts[0].env.CODEX_HOME).toBe(work.dir);
  });

  it('Codex Pretty: the CLI login, also when the row names another account', () => {
    older('src', 'codex', { transport: 'structured', accountId: work.id });
    expect(svc.branchTerminal('src').config).toMatchObject({ accountId: 'cli' });
    expect(pty.starts[0].env.CODEX_HOME).toBeUndefined();
  });

  it('an older Codex thread with no saved account: the login its conversation is on', () => {
    conversationIn(work.dir, 'conv-src', { zst: true });
    older('src', 'codex');
    expect(svc.branchTerminal('src').config).toMatchObject({ accountId: work.id });
    expect(pty.starts[0].env.CODEX_HOME).toBe(work.dir);
    expect(cfg('src')).toEqual({}); // a branch does not change its source
  });

  it('an older Codex thread whose login is not known: the branch saves no guess', () => {
    older('src', 'codex');
    expect(svc.branchTerminal('src').config).not.toHaveProperty('accountId');
  });
});

describe('an older Claude thread whose account is not known', () => {
  it('Branch works: the branch saves the default that it runs on, and the source stays as it was', () => {
    const second = accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    accounts.setDefault('claude', second.id);
    older('src', 'claude-code');
    const b = svc.branchTerminal('src');
    expect(b.config).toMatchObject({ branchFrom: 'conv-src', accountId: second.id });
    expect(pty.starts[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-token-1');
    expect(cfg('src')).toEqual({});
    expect(conversationOf('src')).toBe('conv-src');
  });

  it('it keeps starting on the default of the moment, with its conversation, and nothing is saved', () => {
    older('t1', 'claude-code', { transport: 'structured' });
    svc.ensureStructuredAlive('t1');
    claude.live.clear();
    const second = accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    accounts.setDefault('claude', second.id);
    svc.ensureStructuredAlive('t1');
    expect(claude.starts.map((x) => x.env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(['', 'fake-token-1']);
    expect(claude.starts[1].args).toContain('conv-t1');
    expect(cfg('t1').accountId).toBeUndefined();
  });

  it('its conversation is gone, so it starts a new one: the account of that start is saved', () => {
    svc.setStructuredCommandOverride(null as any);
    older('t1', 'claude-code', { transport: 'structured' });
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[0].args).not.toContain('conv-t1');
    expect(cfg('t1').accountId).toBe('cli');
    expect(cfg('t1').lostConversation).toMatchObject({ externalId: 'conv-t1' });
  });

  it('its conversation is gone and the start fails: no account is saved', () => {
    svc.setStructuredCommandOverride(null as any);
    older('t1', 'claude-code', { transport: 'structured' });
    claude.fail = true;
    expect(svc.ensureStructuredAlive('t1')).toBe(false);
    expect(cfg('t1').accountId).toBeUndefined();
  });

  it('Claude refuses the resume, so a new one starts: the account of that start is saved', () => {
    older('t1', 'claude-code', { transport: 'structured' });
    svc.ensureStructuredAlive('t1');
    expect(cfg('t1').accountId).toBeUndefined();
    claude.unanswered = [{ content: 'go on', source: 'user' }];
    claude.emit('conversation-lost', 't1', 'conv-t1');
    claude.live.delete('t1');
    claude.emit('exit', 't1', 1, 'No conversation found with session ID: conv-t1');
    expect(claude.starts).toHaveLength(2);
    expect(cfg('t1').accountId).toBe('cli');
  });
});

describe('"Switch account" and the conversation of a Codex thread', () => {
  // [conversation is in, the default, the pick, the conversation is kept]. `x` is an added account that never holds it.
  it.each([
    ['cli,work', 'cli', 'cli', true], ['cli,work', 'cli', 'work', true], ['cli,work', 'work', 'cli', true], ['cli,work', 'work', 'work', true],
    ['cli,work', 'cli', 'x', false],
    ['cli', 'cli', 'cli', true], ['cli', 'work', 'cli', true], ['cli', 'cli', 'work', false], ['cli', 'work', 'work', false],
    ['work', 'cli', 'work', true], ['work', 'work', 'cli', false], ['work', 'cli', 'cli', false],
    ['', 'cli', 'cli', true], ['', 'cli', 'work', true], ['', 'work', 'cli', true], ['', 'work', 'work', true],
    ['!work', 'cli', 'cli', true], ['!work', 'cli', 'work', true], ['!work', 'work', 'cli', true], ['!work', 'work', 'work', true],
    ['cli,!work', 'work', 'cli', true], ['cli,!work', 'cli', 'work', true], ['cli,!work', 'cli', 'x', false],
  ])('no saved account, in [%s], default %s, pick %s: kept = %s', async (where, def, pick, kept) => {
    const x = accounts.addFolderAccount('codex', 'X');
    const id = (n: string) => (n === 'work' ? work.id : n === 'x' ? x.id : 'cli');
    for (const w of where.split(',').filter(Boolean)) {
      if (w === '!work') unreadable(work.dir);
      else conversationIn(w === 'cli' ? cliCodexHome : work.dir, 'conv-t1');
    }
    accounts.setDefault('codex', id(def));
    older('t1', 'codex');
    await svc.switchAccount('t1', id(pick));
    expect(cfg('t1').accountId).toBe(id(pick));
    expect(conversationOf('t1')).toBe(kept ? 'conv-t1' : null);
  });

  it('a saved account, and another one is picked: the new login starts a new conversation, as before', async () => {
    older('t1', 'codex', { accountId: 'cli' });
    await svc.switchAccount('t1', work.id);
    expect(conversationOf('t1')).toBeNull();
  });

  // The person corrects an earlier choice: the conversation was in the picked login all the time.
  it.each([
    ['the picked login holds it, the saved one does not', ['cli'], 'conv-t1'],
    ['the picked login holds it, the folder of the saved one cannot be read', ['cli', '!work'], 'conv-t1'],
    ['both hold it: the copy there can be an older one, so it is not resumed', ['cli', 'work'], null],
    ['neither holds it', [], null],
  ])('a saved account, and another is picked: %s', async (_n, where, kept) => {
    if (where.includes('cli')) conversationIn(cliCodexHome, 'conv-t1');
    if (where.includes('work')) conversationIn(work.dir, 'conv-t1');
    if (where.includes('!work')) unreadable(work.dir);
    older('t1', 'codex', { accountId: work.id });
    await svc.switchAccount('t1', 'cli');
    expect(conversationOf('t1')).toBe(kept);
  });

  it('a saved account whose row cannot be used: an unknown list is no proof that the picked login holds it', async () => {
    useAccountsFile('{"claude":[],"codex":[{"id":"lost"}]}');
    older('t1', 'codex', { accountId: 'lost' });
    older('t2', 'codex', { accountId: 'lost' });
    conversationIn(cliCodexHome, 'conv-t2');
    await svc.switchAccount('t1', 'cli');
    await svc.switchAccount('t2', 'cli');
    expect(conversationOf('t1')).toBeNull();
    expect(conversationOf('t2')).toBe('conv-t2'); // its file is there: that is the proof
  });

  it('a Claude thread keeps its conversation, and restarts with it on the picked account', async () => {
    const t = svc.createTerminal('s1', 'claude-code', 'T', false, undefined, undefined, { transport: 'structured' });
    terminalsDb.updateExternalId(db, t.id, 'conv-c');
    const made = accounts.addClaude({ token: 'fake-token-1', label: 'Dispatch login' });
    await svc.switchAccount(t.id, made.id);
    const last = claude.starts.at(-1)!;
    expect(last.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-token-1');
    expect(last.args).toEqual(expect.arrayContaining(['-r', 'conv-c']));
    expect(conversationOf(t.id)).toBe('conv-c');
  });
});

describe('the accounts list is not known as a whole: an account that did not load can hold the conversation too', () => {
  it.each([
    ['a Codex row that cannot be used', '{"claude":[],"codex":[{"id":"lost"}]}'],
    ['a Codex list that is not a list', '{"claude":[],"codex":{}}'],
    ['a file that cannot be parsed', '{ not json'],
    ['a file with no object in it', 'null'],
  ])('%s: the thread opens on the default with nothing saved, and Pretty is refused first', async (_n, text) => {
    useAccountsFile(text);
    conversationIn(cliCodexHome, 'conv-t1');
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(pty.starts).toHaveLength(1);
    expect(cfg('t1')).toEqual({});
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/cannot tell which.*Switch account/) });
    expect(pty.live.has('t1')).toBe(true);
    await svc.switchAccount('t1', 'cli');
    await svc.switchTransport('t1', 'structured');
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it.each([
    ['no accounts.json at all (a fresh install)', null],
    ['a file of an older version, with no Codex list', '{"claude":[]}'],
    ['a list with no added account', '{"claude":[],"codex":[]}'],
  ])('%s: that is a whole list, so the CLI login is found, saved, and Pretty works', async (_n, text) => {
    useAccountsFile(text);
    conversationIn(cliCodexHome, 'conv-t1');
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    expect(cfg('t1').accountId).toBe('cli');
    await svc.switchTransport('t1', 'structured');
    expect(conversationOf('t1')).toBe('conv-t1');
  });
});

describe('an account that was removed', () => {
  it('is cleared on every thread of it, archived ones too; the count is the live ones', () => {
    older('live', 'codex', { accountId: work.id });
    older('old', 'codex', { accountId: work.id });
    older('claude', 'claude-code', { accountId: work.id }); // the same id at another provider
    terminalsDb.archive(db, 'old');
    accounts.remove('codex', work.id);
    expect(clearAccount(db, 'codex', work.id)).toBe(1);
    expect(cfg('live').accountId).toBeUndefined();
    expect(cfg('old').accountId).toBeUndefined();
    expect(cfg('claude').accountId).toBe(work.id);
  });

  it('still saved on a thread: it counts as no saved account, and Branch does not copy it', () => {
    older('t1', 'claude-code', { accountId: 'gone' }, null);
    older('src', 'claude-code', { accountId: 'gone' });
    older('x1', 'codex', { accountId: 'gone' });
    conversationIn(work.dir, 'conv-x1');
    svc.relaunchTerminal('t1');
    svc.relaunchTerminal('src');
    svc.relaunchTerminal('x1');
    expect(cfg('t1').accountId).toBe('cli'); // a new conversation, on the default
    expect(cfg('x1').accountId).toBe(work.id); // the login its conversation is on
    expect(pty.starts).toHaveLength(3);
    expect(svc.branchTerminal('src').config).toMatchObject({ accountId: 'cli' });
  });

  it.each([
    ['is broken', (f: string) => fs.writeFileSync(f, '{ not json')],
    ['has no list for the provider', (f: string) => fs.writeFileSync(f, '{"codex":[]}')],
    ['has a row that cannot be used', (f: string) => fs.writeFileSync(f, '{"claude":[{"id":"mine"}]}')],
    ['is missing', (f: string) => fs.rmSync(f, { force: true })],
  ])('the accounts list %s: the account is not "removed", and the thread keeps it', (_n, spoil) => {
    accounts.addClaude({ token: 'fake-token-1', label: 'Second' });
    spoil(path.join(sandbox, 'data', 'accounts.json'));
    const reread = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
    svc.setAccountLogin((type, config) => reread.threadLogin(type, config));
    svc.setAccountDirectory(reread.directory());
    older('t1', 'claude-code', { accountId: 'mine' }, null);
    svc.relaunchTerminal('t1');
    expect(cfg('t1').accountId).toBe('mine');
    older('src', 'claude-code', { accountId: 'mine' });
    expect(svc.branchTerminal('src').config).toMatchObject({ accountId: 'mine' });
  });
});

describe('an older Codex thread with no saved account, switched to Pretty', () => {
  it.each([
    ['plain', {}], ['compressed', { zst: true }], ['archived', { zst: true, archived: true }],
  ])('on the CLI login (%s file), with an added account as the default: it switches and keeps its conversation', async (_n, file) => {
    conversationIn(cliCodexHome, 'conv-t1', file);
    accounts.setDefault('codex', work.id);
    older('t1', 'codex');
    await svc.switchTransport('t1', 'structured');
    expect(codex.starts).toHaveLength(1);
    expect(cfg('t1')).toMatchObject({ transport: 'structured', accountId: 'cli' });
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it('on an added account, with the CLI login as the default: refused, and nothing changes', async () => {
    conversationIn(work.dir, 'conv-t1', { zst: true });
    older('t1', 'codex');
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/CLI login only/) });
    expect(cfg('t1')).toEqual({});
    expect(conversationOf('t1')).toBe('conv-t1');
    expect(codex.starts).toHaveLength(0);
  });

  it('in two logins: refused with the reason, and nothing changes', async () => {
    conversationIn(cliCodexHome, 'conv-t1');
    conversationIn(work.dir, 'conv-t1');
    older('t1', 'codex');
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/cannot tell which/) });
    expect(cfg('t1')).toEqual({});
  });

  it('in no login: refused, though the CLI login is the default, and nothing changes; "Switch account" answers it', async () => {
    older('t1', 'codex');
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/cannot tell which/) });
    expect(cfg('t1')).toEqual({});
    await svc.switchAccount('t1', 'cli');
    await svc.switchTransport('t1', 'structured');
    expect(cfg('t1')).toMatchObject({ transport: 'structured', accountId: 'cli' });
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it('with no added Codex account: still refused without the file, and "Switch account" to the only login answers it', async () => {
    accounts.remove('codex', work.id);
    older('t1', 'codex');
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Switch account/) });
    await svc.switchAccount('t1', 'cli');
    await svc.switchTransport('t1', 'structured');
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it('a login folder cannot be read: refused before anything stops, also when the CLI login holds the conversation', async () => {
    conversationIn(cliCodexHome, 'conv-t1');
    unreadable(work.dir);
    older('t1', 'codex');
    svc.relaunchTerminal('t1');
    await expect(svc.switchTransport('t1', 'structured')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/cannot tell which.*Switch account/) });
    expect(pty.live.has('t1')).toBe(true); // refused before the CLI was stopped
    expect(cfg('t1')).toEqual({});
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it('a new thread saved its account, so it switches after its first message, though no file is there yet', async () => {
    const t = svc.createTerminal('s1', 'codex', 'T');
    await expect(svc.switchTransport(t.id, 'structured')).rejects.toMatchObject({ message: expect.stringMatching(/no session yet/) }); // the older rule, for every harness
    terminalsDb.updateExternalId(db, t.id, 'conv-new');
    await svc.switchTransport(t.id, 'structured');
    expect(cfg(t.id)).toMatchObject({ transport: 'structured', accountId: 'cli' });
    expect(conversationOf(t.id)).toBe('conv-new');
  });

  it('a move to the login its conversation is on keeps the conversation', async () => {
    conversationIn(work.dir, 'conv-t1', { zst: true });
    older('t1', 'codex');
    await svc.switchAccount('t1', work.id);
    expect(conversationOf('t1')).toBe('conv-t1');
  });

  it('back from Pretty, the CLI login it ran on is saved', async () => {
    older('t1', 'codex', { transport: 'structured' });
    await svc.switchTransport('t1', 'pty');
    expect(cfg('t1')).toMatchObject({ accountId: 'cli' });
    accounts.setDefault('codex', work.id);
    expect(pty.starts[0].env.CODEX_HOME).toBeUndefined();
  });
});
