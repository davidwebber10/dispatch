// packages/core/src/auth/accounts.ts
// Several accounts per harness (docs/superpowers/specs/2026-11-06-multi-account-design.md).
//
// `cli` is always an account for Claude and for Codex: the CLI's own login on this machine (the
// keychain or credentials file; ~/.codex). An added Claude account is a saved token from the
// headless login (`claude setup-token`); an added Codex account is a folder of its own under
// `<dataDir>/codex-accounts/<id>` that holds that login's auth.json and sessions, used as
// CODEX_HOME. The file `<dataDir>/accounts.json` (0600) holds them and the per-harness default.
// Since 4.22.0 (spec 2026-12-08) Grok and Antigravity have accounts too: a folder under
// `<dataDir>/grok-accounts/<id>` or `<dataDir>/agy-accounts/<id>`, with the environment that
// `providers/account-providers.ts` gives each provider.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { UsageAccess } from '../limits/gauge.js';
import { privsep } from '../privsep/config.js';
import { agentDirFor } from '../privsep/paths.js';
import { agentMkdir } from '../privsep/agent-fs.js';
import {
  ACCOUNT_PROVIDERS, ACCOUNT_PROVIDER_SPECS, GROK_ACCOUNT_HOME, accountProviderOfType, isAccountProvider,
  type AccountProvider, type FolderAccountProvider,
} from '../providers/account-providers.js';
import { codexHomeHolds } from '../analytics/codex-locate.js';
import type { AccountDirectory, AccountLogin } from '../sessions/thread-account.js';
import { refreshAgyAccountHome } from '../providers/agy-account-home.js';
import { writeGrokAccountHome } from '../providers/grok-home.js';

export { ACCOUNT_PROVIDERS, type AccountProvider, type FolderAccountProvider };
export const CLI_ACCOUNT_ID = 'cli';

/**
 * A saved Claude account. On a LOCAL install it holds a `claude setup-token` token (injected as
 * CLAUDE_CODE_OAUTH_TOKEN). On a HOSTED box (the clean login, auth/claude-cli-login.ts) `token` is ''
 * and `configDir` is the account's own CLAUDE_CONFIG_DIR, where Claude Code keeps its own credential.
 */
export interface ClaudeAccount { id: string; label: string; email?: string; accountUuid?: string; plan?: string; token: string; configDir?: string; addedAt: string }
/** An added account that is a folder of its own under the data dir (Codex, Grok, Antigravity). */
export interface FolderAccount { id: string; label: string; email?: string; dir: string; addedAt: string }
export type CodexAccount = FolderAccount;
/** What `AccountsStore.remove` did besides the removal: files of threads it kept (review A4). */
export interface RemoveResult { kept?: { dir: string; count: number } }
/** The folder under the data dir that holds what threads wrote in a removed account's home (review A4). */
export const REMOVED_ACCOUNTS_DIR = 'removed-accounts';
/**
 * The wire shape: never the token. `usageAccess` (W1-H, Claude only): what the sign-in can do for the
 * usage figures, from the gauge's last read; absent until a read has said.
 */
/**
 * What kind of login an account is: the machine's own (`cli`), a sign-in that Dispatch saved
 * (`saved`: a `setup-token` login, which has no claude.ai connectors), or a login folder of its
 * own (`folder`: a hosted Claude account, a Codex account). The word for the secret is not used
 * here on purpose: a test proves the public view never holds it.
 */
export type AccountKind = 'cli' | 'saved' | 'folder';
export interface PublicAccount { id: string; label: string; email?: string; plan?: string; isCli: boolean; kind: AccountKind; addedAt: string | null; usageAccess?: UsageAccess }
export interface AccountsView { claude: PublicAccount[]; codex: PublicAccount[]; grok: PublicAccount[]; agy: PublicAccount[]; defaults: Record<AccountProvider, string> }

interface FileShape {
  claude: ClaudeAccount[]; codex: FolderAccount[]; grok: FolderAccount[]; agy: FolderAccount[];
  defaults: Partial<Record<AccountProvider, string>>; cliLabels?: Partial<Record<AccountProvider, string>>;
}

/** What a Codex login file says about its account: the email and plan inside its id token. */
export interface CodexIdentity { email?: string; plan?: string }

/**
 * Read the account behind a Codex `auth.json` (2026-11-06): the `tokens.id_token` is a JWT whose
 * payload carries `email` and, under the OpenAI claim, `chatgpt_plan_type`. Nothing is verified
 * (the CLI did that); this only names the account. Null when the file has no id token.
 */
export function parseCodexAuth(text: string): CodexIdentity | null {
  try {
    const j = JSON.parse(text);
    const idToken = j?.tokens?.id_token;
    if (typeof idToken !== 'string') return null;
    const part = idToken.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const plan = payload?.['https://api.openai.com/auth']?.chatgpt_plan_type;
    return {
      ...(typeof payload?.email === 'string' ? { email: payload.email } : {}),
      ...(typeof plan === 'string' && plan ? { plan: plan.charAt(0).toUpperCase() + plan.slice(1) } : {}),
    };
  } catch { return null; }
}

const CLI_LABEL: Record<AccountProvider, string> = {
  claude: 'CLI login (this computer)', codex: 'CLI login (this computer)', grok: 'CLI login (this computer)', agy: 'CLI login (this computer)',
};
/** The provider id of a terminal type, or null for a harness without accounts. */
export const accountProviderOf = accountProviderOfType;

export class AccountsStore {
  private readonly file: string;
  private data: FileShape;
  private listeners: (() => void)[] = [];
  private usageAccessOf: ((accountId: string) => UsageAccess | null) | null = null;
  private checkListeners: ((accountId: string) => void)[] = [];

  /** True when `accounts.json` was there at start: this install has run with accounts before. */
  private readonly hadStore: boolean;
  /** The providers whose whole list is known. Not here: the list could not be read, so a missing account proves nothing. */
  private readonly listed = new Set<AccountProvider>();
  /**
   * The providers with an account that could not be loaded: the file is there and cannot be read, or a row of it
   * cannot be used. Not the opposite of `listed`: with no file, or no list for a provider, nothing failed to load.
   */
  private readonly uncertain = new Set<AccountProvider>();

  /**
   * `realHome`: the owner's home folder (defaults to os.homedir()). An Antigravity account's folder
   * stands in for it and links its entries (plan Task 13).
   */
  constructor(private readonly dataDir: string, protected readonly realHome: string = os.homedir()) {
    this.file = path.join(dataDir, 'accounts.json');
    this.hadStore = fs.existsSync(this.file);
    this.data = this.load();
  }

  onChange(fn: () => void): void { this.listeners.push(fn); }
  /** Where the view learns what each Claude sign-in can do for the usage figures (the gauge). */
  setUsageAccessSource(fn: (accountId: string) => UsageAccess | null): void { this.usageAccessOf = fn; }
  /** What one Claude account's sign-in can do for the usage figures, or null when not known. */
  claudeUsageAccess(accountId: string): UsageAccess | null {
    try { return this.usageAccessOf?.(accountId) ?? null; } catch { return null; }
  }
  /** "Check again" (W1-H): the owner asks for a Claude account's usage read now. The gauge listens. */
  onCheckUsage(fn: (accountId: string) => void): void { this.checkListeners.push(fn); }
  checkUsage(accountId: string): void { for (const fn of this.checkListeners) { try { fn(accountId); } catch { /* a listener's own problem */ } } }
  private changed(): void { for (const fn of this.listeners) { try { fn(); } catch { /* a listener's own problem */ } } }

  private load(): FileShape {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // An accounts.json of 4.21 or older has no `grok` and no `agy`: they start empty.
      // Each `dir` is read as its resolved path (review A5): a trailing "/" or "/./" in a hand-edited row
      // must not make a check see one folder and a file call reach another (lstat of "x/" follows a link).
      const folders = (v: unknown): FolderAccount[] => (Array.isArray(v) ? v.filter((a: any) => a && typeof a.id === 'string' && typeof a.dir === 'string' && a.dir).map((a: FolderAccount) => ({ ...a, dir: path.resolve(a.dir) })) : []);
      const data: FileShape = {
        claude: Array.isArray(j?.claude) ? j.claude.filter((a: any) => a && typeof a.id === 'string' && typeof a.token === 'string' && (a.token !== '' || typeof a.configDir === 'string')) : [],
        codex: folders(j?.codex),
        grok: folders(j?.grok),
        agy: folders(j?.agy),
        defaults: j?.defaults && typeof j.defaults === 'object' ? j.defaults : {},
        ...(j?.cliLabels && typeof j.cliLabels === 'object' ? { cliLabels: j.cliLabels } : {}),
      };
      // A row that could not be used is still an account: that list is not known as a whole.
      for (const p of ACCOUNT_PROVIDERS) {
        if (Array.isArray(j?.[p]) && j[p].length === data[p].length) this.listed.add(p);
        else if (!j || typeof j !== 'object' || Array.isArray(j) || j[p] !== undefined) this.uncertain.add(p);
      }
      return data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') for (const p of ACCOUNT_PROVIDERS) this.uncertain.add(p);
      return { claude: [], codex: [], grok: [], agy: [], defaults: {} };
    }
  }

  private save(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, this.file);
    if (!this.hadStore) for (const p of ACCOUNT_PROVIDERS) this.listed.add(p); // the first list of this install: all of it is ours
    this.changed();
  }

  /**
   * The single saved login of earlier versions (`<dataDir>/claude-oauth-token`) becomes the
   * account `saved`, once. The file stays: older code paths read it.
   *
   * It becomes the Claude default only on the first start with accounts (no `accounts.json`
   * yet): in the single-login era the saved token was the login of every thread, so that upgrade
   * keeps what the install did. On an install that already has an account store, a token file
   * that appears later (a sign-in in the app wrote it) must not move new threads and scheduled
   * runs to another login: there the effective default was the CLI login, and it stays (issue 185).
   * A setup-token login also has no claude.ai connectors, so the move took tools away.
   */
  migrateSavedClaudeToken(token: string | null): void {
    if (!token || this.data.claude.some((a) => a.token === token)) return;
    if (this.data.claude.some((a) => a.id === 'saved')) return;
    this.data.claude.push({ id: 'saved', label: 'Dispatch login', token, addedAt: new Date().toISOString() });
    const takesDefault = !this.hadStore && !this.data.defaults.claude;
    if (takesDefault) this.data.defaults.claude = 'saved';
    else console.log('[accounts] a saved Claude login became the account "Dispatch login"; the default account did not change');
    this.save();
  }

  view(): AccountsView {
    // `kind` (spec 2026-11-23): a saved sign-in has no claude.ai connectors, and the page says so.
    const pub = (a: { id: string; label: string; email?: string; plan?: string; addedAt: string; configDir?: string; dir?: string }): PublicAccount =>
      ({ id: a.id, label: a.label, ...(a.email ? { email: a.email } : {}), ...(a.plan ? { plan: a.plan } : {}), isCli: false, kind: a.configDir || a.dir ? 'folder' : 'saved', addedAt: a.addedAt });
    const cli = (p: AccountProvider): PublicAccount => ({ id: CLI_ACCOUNT_ID, label: this.data.cliLabels?.[p] || CLI_LABEL[p], isCli: true, kind: 'cli', addedAt: null });
    const withAccess = (a: PublicAccount): PublicAccount => { const u = this.claudeUsageAccess(a.id); return u ? { ...a, usageAccess: { state: u.state, lastOkAt: u.lastOkAt } } : a; };
    return {
      claude: [cli('claude'), ...this.data.claude.map(pub)].map(withAccess),
      codex: [cli('codex'), ...this.data.codex.map(pub)],
      grok: [cli('grok'), ...this.data.grok.map(pub)],
      agy: [cli('agy'), ...this.data.agy.map(pub)],
      defaults: Object.fromEntries(ACCOUNT_PROVIDERS.map((p) => [p, this.defaultId(p)])) as Record<AccountProvider, string>,
    };
  }

  /**
   * Every account of a provider, `cli` first: for the usage gauge. `stockLabel`: the CLI login still has its
   * stock name (the owner did not name it), so the gauge may name it by its plan (owner decision N44).
   */
  list(provider: AccountProvider): { id: string; label: string; stockLabel?: true }[] {
    return this.view()[provider].map((a) => ({ id: a.id, label: a.label, ...(a.isCli && !this.data.cliLabels?.[provider] ? { stockLabel: true as const } : {}) }));
  }

  /** The added accounts of a provider (not `cli`). */
  private listOf(provider: AccountProvider): (ClaudeAccount | FolderAccount)[] {
    return this.data[provider];
  }

  has(provider: AccountProvider, id: string): boolean {
    return id === CLI_ACCOUNT_ID || this.listOf(provider).some((a) => a.id === id);
  }

  /** True when an account is gone for certain: the list was read and does not hold it. */
  removed(provider: AccountProvider, id: string): boolean {
    return this.listed.has(provider) && !this.has(provider, id);
  }

  /**
   * True when the whole list of a provider is known: the file was read with every row usable, or this
   * install had no file at start (then there are no added accounts to miss). A file that could not be read,
   * or a row that could not be used: false.
   */
  loadedWhole(provider: AccountProvider): boolean {
    // `uncertain` is set only when a file was unreadable or a row unusable. A file with no key for this provider
    // (a `{ codex: [] }` of an older install) holds no added account of it, so it is whole too.
    return this.listed.has(provider) || !this.uncertain.has(provider);
  }

  defaultId(provider: AccountProvider): string {
    const d = this.data.defaults[provider];
    return d && this.has(provider, d) ? d : CLI_ACCOUNT_ID;
  }

  /** What the threads need to know about accounts, by thread type (sessions/thread-account.ts). */
  directory(): AccountDirectory {
    return {
      has: (type, id) => { const p = accountProviderOfType(type); return p ? this.has(p, id) : false; },
      removed: (type, id) => { const p = accountProviderOfType(type); return p ? this.removed(p, id) : false; },
      defaultId: (type) => { const p = accountProviderOfType(type); return p ? this.defaultId(p) : CLI_ACCOUNT_ID; },
      // Only Codex keeps its conversations in the folder of the login. The others share one place, or
      // (Antigravity) have no file that Dispatch can match to a conversation.
      holders: (type, conversationId) => {
        if (accountProviderOfType(type) !== 'codex') return null;
        const at = this.list('codex').map((a) => ({ id: a.id, holds: codexHomeHolds(this.codexHomeOrCli(a.id), conversationId) }));
        return { holding: at.filter((a) => a.holds).map((a) => a.id), unread: at.filter((a) => a.holds === null).map((a) => a.id), listUncertain: this.uncertain.has('codex') };
      },
    };
  }

  setDefault(provider: AccountProvider, id: string): void {
    if (!this.has(provider, id)) throw new Error('unknown account');
    this.data.defaults[provider] = id;
    this.save();
  }

  addClaude(input: { token: string; label?: string; email?: string; accountUuid?: string; plan?: string }): ClaudeAccount {
    const existing = this.data.claude.find((a) => a.token === input.token || (input.accountUuid && a.accountUuid === input.accountUuid));
    if (existing) {
      // The same account again: a fresh token replaces the old one; the label and profile refresh.
      Object.assign(existing, { token: input.token, ...(input.label ? { label: input.label } : {}), ...(input.email ? { email: input.email } : {}), ...(input.accountUuid ? { accountUuid: input.accountUuid } : {}), ...(input.plan ? { plan: input.plan } : {}) });
      this.save();
      return existing;
    }
    const a: ClaudeAccount = { id: randomUUID().slice(0, 8), label: input.label?.trim() || input.email || 'Claude account', token: input.token, addedAt: new Date().toISOString(), ...(input.email ? { email: input.email } : {}), ...(input.accountUuid ? { accountUuid: input.accountUuid } : {}), ...(input.plan ? { plan: input.plan } : {}) };
    this.data.claude.push(a);
    this.save();
    return a;
  }

  /**
   * "Sign in again" for one saved account (W1-H): the new token replaces the old one in place, so
   * the account keeps its id, its name and its pinned threads. False when the id is not a saved account.
   */
  replaceClaudeToken(id: string, token: string, profile: { email?: string; accountUuid?: string; plan?: string } = {}): ClaudeAccount | null {
    const a = this.data.claude.find((x) => x.id === id);
    if (!a || !token) return null;
    Object.assign(a, { token }, Object.fromEntries(Object.entries(profile).filter(([, v]) => typeof v === 'string' && v)));
    this.save();
    return a;
  }

  /**
   * Fill in what the profile call or a usage read learned. Saves only when a value changed: a save tells
   * every listener, and the usage gauge reads again on that (a write on every read would loop).
   */
  updateClaude(id: string, patch: { email?: string; accountUuid?: string; plan?: string; label?: string }): void {
    const a = this.data.claude.find((x) => x.id === id);
    if (!a) return;
    const changes = Object.entries(patch).filter(([k, v]) => typeof v === 'string' && v && (a as unknown as Record<string, unknown>)[k] !== v);
    if (!changes.length) return;
    Object.assign(a, Object.fromEntries(changes));
    this.save();
  }

  /** The plan name the list holds for an added Claude account, or undefined. */
  claudePlan(id: string): string | undefined {
    return this.data.claude.find((x) => x.id === id)?.plan || undefined;
  }

  /**
   * A new folder account (Codex, Grok, Antigravity): its own folder under `<dataDir>/<spec.folder>/<id>`,
   * to be signed in with that provider's environment pointed at it. The default label is `<Title> account`.
   */
  addFolderAccount(provider: FolderAccountProvider, label: string): FolderAccount {
    const spec = ACCOUNT_PROVIDER_SPECS[provider];
    const id = randomUUID().slice(0, 8);
    const dir = path.join(agentDirFor(this.dataDir, spec.folder!), id);
    if (privsep()) agentMkdir(dir); else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const a: FolderAccount = { id, label: label.trim() || `${spec.title} account`, dir, addedAt: new Date().toISOString() };
    this.data[provider].push(a);
    this.save();
    return a;
  }

  /** The folder of an added folder account, or null (`cli`, or an id that is not there). */
  accountDir(provider: FolderAccountProvider, id: string): string | null {
    return this.data[provider].find((a) => a.id === id)?.dir ?? null;
  }

  /** Fill in what was learned about a folder account (its email), or rename it. */
  updateFolderAccount(provider: FolderAccountProvider, id: string, patch: { email?: string; label?: string }): void {
    const a = this.data[provider].find((x) => x.id === id);
    if (!a) return;
    Object.assign(a, Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === 'string' && v)));
    this.save();
  }

  /** Whether an added Codex or Grok account's folder holds a login yet (`<dir>/auth.json`). */
  signedIn(provider: 'codex' | 'grok', id: string): boolean {
    const dir = this.accountDir(provider, id);
    return !!dir && fs.existsSync(path.join(dir, 'auth.json'));
  }

  /** A new Codex account: its own folder, to be signed in by a "Sign in — Codex" thread under that CODEX_HOME. */
  addCodex(label: string): CodexAccount {
    return this.addFolderAccount('codex', label);
  }

  updateCodex(id: string, patch: { email?: string; label?: string }): void {
    this.updateFolderAccount('codex', id, patch);
  }

  /** Name an account yourself (2026-11-06). The CLI login takes a name too; empty restores its stock name. */
  rename(provider: AccountProvider, id: string, label: string): void {
    const name = label.trim();
    if (id === CLI_ACCOUNT_ID) {
      this.data.cliLabels = { ...this.data.cliLabels, [provider]: name };
      if (!name) delete this.data.cliLabels[provider];
      this.save();
      return;
    }
    const a = this.listOf(provider).find((x) => x.id === id);
    if (!a) throw new Error('unknown account');
    if (!name) throw new Error('a name is required');
    a.label = name;
    this.save();
  }

  /** The folder a Codex account's login lives in: its own for an added account, the CLI's for `cli`. */
  codexHomeOrCli(id: string): string {
    return id === CLI_ACCOUNT_ID ? (process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) : this.codexHome(id) ?? '';
  }

  /** Who a Codex account is, from its auth.json (see parseCodexAuth); null when not signed in. */
  codexIdentity(id: string): CodexIdentity | null {
    const dir = this.codexHomeOrCli(id);
    if (!dir) return null;
    try { return parseCodexAuth(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8')); } catch { return null; }
  }

  /**
   * Remove an added account. False: no such account. `kept` (review A4): an Antigravity account's home
   * held files that threads wrote; they were moved to `kept.dir` before the folder was deleted.
   */
  remove(provider: AccountProvider, id: string): false | RemoveResult {
    if (id === CLI_ACCOUNT_ID) throw new Error('the CLI login cannot be removed here');
    const list = this.listOf(provider);
    const i = list.findIndex((a) => a.id === id);
    if (i < 0) return false;
    const [gone] = list.splice(i, 1);
    const kept = provider !== 'claude' ? this.removeAccountFolder(provider, gone as FolderAccount) : undefined;
    // A hosted Claude account's own config dir: its shared parts are symlinks, so only the links go.
    if (provider === 'claude' && (gone as ClaudeAccount).configDir) { try { fs.rmSync((gone as ClaudeAccount).configDir!, { recursive: true, force: true }); } catch { /* best effort */ } }
    if (this.data.defaults[provider] === id) delete this.data.defaults[provider];
    this.save();
    return kept ? { kept } : {};
  }

  /**
   * Whether a row's folder is where this store makes account folders: `<dataDir>/<spec.folder>/<id>`
   * (resolved), and a real folder, not a link. A row that names any other folder (an accounts.json
   * edited by hand, or by a tool) is never written into, linked into or deleted: remove and prepare
   * act on the row only.
   */
  private isAccountFolder(provider: FolderAccountProvider, a: FolderAccount): boolean {
    const dir = path.resolve(a.dir);
    // Directly in THIS store's folder for the provider (review A5): a `…/agy-accounts/<id>` elsewhere is not one.
    if (path.basename(dir) !== a.id || path.dirname(dir) !== path.resolve(agentDirFor(this.dataDir, ACCOUNT_PROVIDER_SPECS[provider].folder!))) return false;
    // A folder that is a link (planted, or left by a tool) is never written through or deleted through.
    try { return !fs.lstatSync(dir).isSymbolicLink(); } catch { return true; /* absent: nothing to reach */ }
  }

  /**
   * Delete an added account's folder (plan 2026-12-08, Review Focus 2). An Antigravity account's
   * folder is full of links into the real home folder: only the links go, never what they point to.
   * `fs.rmSync` does not follow a link at any depth (it removes the link itself). A row whose folder is
   * not an account folder, or is a link (isAccountFolder), keeps that folder or link: only the row goes.
   */
  private removeAccountFolder(provider: FolderAccountProvider, a: FolderAccount): RemoveResult['kept'] {
    if (!this.isAccountFolder(provider, a)) {
      console.warn(`[accounts] the ${provider} account "${a.id}" was removed; its folder was left, because it is not an account folder`);
      return undefined;
    }
    let kept: RemoveResult['kept'];
    try {
      const st = fs.lstatSync(a.dir);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (provider === 'agy') {
          const r = this.keepThreadFiles(provider, a);
          // A file that could not be moved is never deleted: the folder stays, and the log says so.
          if (!r.ok) { console.warn(`[accounts] the ${provider} account "${a.id}" was removed; its folder was left, because a file that a thread wrote could not be moved out of it`); return r.kept; }
          kept = r.kept;
        }
        fs.rmSync(a.dir, { recursive: true, force: true });
      }
    } catch { /* absent, or best effort */ }
    return kept;
  }

  /**
   * Move what threads wrote in an Antigravity account's home folder (review A4) to
   * `<dataDir>/removed-accounts/<provider>-<id>-<YYYYMMDD-HHMMSS>/`, keeping relative paths:
   *   - each REAL entry (not a symlink) at the top of the folder, except `.gemini` (the account's own
   *     login) and `Library` (the mirror's folder). The mirror makes only links there, so a real entry is
   *     a thread's: a new file, or a file a tool put over a link with a temp file and a rename;
   *   - each real FILE below `Library`, except under `Library/Keychains` (the account's keychain). The
   *     mirror makes only folders and links below `Library`.
   * Each move is a rename (same file system), never a copy and a delete, and nothing behind a link is
   * read or moved. `ok` is false when a move failed: the caller then deletes nothing.
   */
  private keepThreadFiles(provider: FolderAccountProvider, a: FolderAccount): { ok: boolean; kept?: { dir: string; count: number } } {
    const found: string[] = [];
    const lst = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };
    let top: string[] = [];
    try { top = fs.readdirSync(a.dir); } catch { return { ok: true }; }
    for (const name of top) {
      if (name === '.gemini' || name === 'Library') continue;
      const st = lst(path.join(a.dir, name));
      if (st && !st.isSymbolicLink()) found.push(name);
    }
    const walk = (rel: string): void => {
      let names: string[] = [];
      try { names = fs.readdirSync(path.join(a.dir, rel)); } catch { return; }
      for (const name of names) {
        const r = path.join(rel, name);
        if (r === path.join('Library', 'Keychains')) continue;
        const st = lst(path.join(a.dir, r));
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(r);
        else found.push(r);
      }
    };
    const lib = lst(path.join(a.dir, 'Library'));
    if (lib?.isDirectory() && !lib.isSymbolicLink()) walk('Library');
    if (found.length === 0) return { ok: true };
    const stamp = (() => {
      const d = new Date(); const p2 = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    })();
    const root = path.join(this.dataDir, REMOVED_ACCOUNTS_DIR);
    let dir = path.join(root, `${provider}-${a.id}-${stamp}`);
    if (fs.existsSync(dir)) dir = `${dir}-${randomUUID().slice(0, 4)}`;
    let moved = 0;
    let ok = true;
    for (const rel of found) {
      try {
        const dest = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.renameSync(path.join(a.dir, rel), dest);
        moved += 1;
      } catch { ok = false; }
    }
    try { fs.chmodSync(root, 0o700); } catch { /* best effort */ }
    return { ok, ...(moved > 0 ? { kept: { dir, count: moved } } : {}) };
  }

  claudeToken(id: string): string | null {
    return this.data.claude.find((a) => a.id === id)?.token || null;
  }

  /** The CLAUDE_CONFIG_DIR of a hosted (clean-login) account, or null. */
  claudeConfigDir(id: string): string | null {
    return this.data.claude.find((a) => a.id === id)?.configDir ?? null;
  }

  /**
   * A hosted (clean-login) Claude account: its own config dir, no token. An existing account with this
   * id is updated (Sign in again); a new one is added. The profile comes from `claude auth status`.
   */
  upsertClaudeConfigDir(input: { id: string; label: string; configDir: string; email?: string; plan?: string }): ClaudeAccount {
    const existing = this.data.claude.find((a) => a.id === input.id);
    const patch = { configDir: input.configDir, ...(input.email ? { email: input.email } : {}), ...(input.plan ? { plan: input.plan } : {}) };
    if (existing) { Object.assign(existing, patch); this.save(); return existing; }
    const a: ClaudeAccount = { id: input.id, label: input.label.trim() || input.email || 'Claude account', token: '', addedAt: new Date().toISOString(), ...patch };
    this.data.claude.push(a);
    this.save();
    return a;
  }

  /** A short stamp of a saved account's token (a hash, never the token): it changes when the token does. Null for `cli` and unknown ids. */
  claudeTokenStamp(id: string): string | null {
    const token = this.claudeToken(id);
    return token ? createHash('sha256').update(token).digest('hex').slice(0, 12) : null;
  }

  codexHome(id: string): string | null {
    return this.accountDir('codex', id);
  }

  /** Whether a Codex account's folder holds a login yet. */
  codexSignedIn(id: string): boolean {
    return this.signedIn('codex', id);
  }

  /**
   * The env overlay for one thread (the PTY path and the structured path alike), from its
   * `config.accountId`, else the provider's default. Claude `cli` sets the token variable EMPTY,
   * which makes the CLI use its own login even when the daemon's default env holds a saved token.
   */
  spawnEnv(type: string, config: Record<string, unknown> | null | undefined): Record<string, string> {
    return this.loginOf(type, config).env;
  }

  /**
   * The account a thread runs on and its environment, from one answer (plan 2026-12-21, 2.2): the env is
   * built for exactly the id returned, so a figure the process reports can be filed under that id.
   * `accountId` is null for a type with no accounts. Makes the account's files first, as threadEnv does.
   */
  threadLogin(type: string, config: Record<string, unknown> | null | undefined): AccountLogin {
    this.prepare(type, config);
    return this.loginOf(type, config);
  }

  /** The account `threadLogin` answers, with nothing made on disk and no env built. */
  threadAccountId(type: string, config: Record<string, unknown> | null | undefined): string | null {
    const provider = this.providerFor(type, config);
    return provider ? this.accountIdFor(provider, config) : null;
  }

  private loginOf(type: string, config: Record<string, unknown> | null | undefined): AccountLogin {
    const provider = this.providerFor(type, config);
    if (!provider) return { accountId: null, env: {} };
    const id = this.accountIdFor(provider, config);
    return { accountId: id, env: this.envOf(provider, id) };
  }

  private envOf(provider: AccountProvider, id: string): Record<string, string> {
    if (provider === 'claude') {
      if (id === CLI_ACCOUNT_ID) return { CLAUDE_CODE_OAUTH_TOKEN: '' };
      // A hosted account: Claude Code's own login in its own config dir, never a token.
      const configDir = this.claudeConfigDir(id);
      if (configDir) return { CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_OAUTH_TOKEN: '' };
      const token = this.claudeToken(id);
      return token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {};
    }
    if (id === CLI_ACCOUNT_ID) return {};
    const dir = this.accountDir(provider, id);
    return dir ? ACCOUNT_PROVIDER_SPECS[provider].env(dir) : {};
  }

  /** The provider of a thread: its type's, or for a "Sign in — X" shell thread its `signIn`. */
  private providerFor(type: string, config: Record<string, unknown> | null | undefined): AccountProvider | null {
    return accountProviderOfType(type) ?? (isAccountProvider(config?.signIn) ? config.signIn : null);
  }

  /** The account a thread runs on: its `accountId` when that account exists, else the default. */
  private accountIdFor(provider: AccountProvider, config: Record<string, unknown> | null | undefined): string {
    const wanted = typeof config?.accountId === 'string' && config.accountId ? config.accountId : this.defaultId(provider);
    return this.has(provider, wanted) ? wanted : this.defaultId(provider);
  }

  /**
   * Make what an account's thread needs on disk before it starts (spec 5.3, "made again at each
   * start"). An added Antigravity account: its home folder, with links to the real home refreshed
   * (providers/agy-account-home.ts). An added Grok account: its Grok home with no auth.json (review A2).
   * Every other account: nothing. Never throws.
   *
   * Privilege separation: nothing is made. The account folder belongs to the agent there, and the
   * daemon must not write or link below a folder a workload controls (as `writeGrokHome`); no new
   * Antigravity account is offered on such a box (routes/accounts.ts).
   */
  prepare(type: string, config: Record<string, unknown> | null | undefined): void {
    try {
      const provider = this.providerFor(type, config);
      if ((provider !== 'agy' && provider !== 'grok') || privsep()) return;
      const id = this.accountIdFor(provider, config);
      if (id === CLI_ACCOUNT_ID) return;
      const a = this.data[provider].find((x) => x.id === id);
      if (!a || !this.isAccountFolder(provider, a)) return;
      if (provider === 'agy') refreshAgyAccountHome({ dir: a.dir, realHome: this.realHome });
      // A Grok account (review A2): its own GROK_HOME, a mirror of ~/.grok with no auth.json.
      else writeGrokAccountHome(path.join(a.dir, GROK_ACCOUNT_HOME), path.join(this.realHome, '.grok'));
    } catch { /* a thread still starts; the CLI says what it misses */ }
  }

  /** The environment of a thread's account, with its files made first (`prepare`, then `spawnEnv`). */
  threadEnv(type: string, config: Record<string, unknown> | null | undefined): Record<string, string> {
    return this.threadLogin(type, config).env;
  }
}

/**
 * Keep the token a Claude login captured (POST /api/accounts/claude/login, the headless
 * `claude setup-token` flow). The profile is read FIRST, so a login to a Claude account Dispatch
 * already has (signing a signed-out account in again from a thread's "Sign in") replaces that
 * account's token — addClaude matches it by its account id — instead of adding a duplicate the
 * thread is not pinned to. Without a profile (offline) the token is added under the label.
 *
 * `accountId` (W1-H, "Sign in again" on one account): that saved account's token is replaced in
 * place, whatever the profile says. A `claude setup-token` token cannot read the profile (403 for
 * scope), so such an account holds no Claude account id to match by. An id that is gone, or `cli`,
 * falls back to the match above.
 */
/**
 * Where a Claude sign-in with no account of its own lands (spec 2026-11-23, section 3). The generic
 * card (Chat, the signed-out banner) cannot name an account, so: when the default is a token
 * account, that account gets the new token; when the default is the CLI login, which a
 * `setup-token` sign-in cannot repair, the token becomes a new account with a dated label. That
 * new account is not the default: the page asks the owner first.
 */
export function genericClaudeSignInTarget(accounts: AccountsStore, now: Date = new Date()): { label: string; accountId?: string } {
  const def = accounts.defaultId('claude');
  if (def !== CLI_ACCOUNT_ID && accounts.claudeToken(def)) {
    return { label: accounts.list('claude').find((a) => a.id === def)?.label ?? 'Claude account', accountId: def };
  }
  return { label: `Dispatch login, ${now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` };
}

export async function adoptClaudeLoginToken(
  accounts: AccountsStore,
  token: string,
  label: string,
  fetchProfile: (token: string) => Promise<{ email?: string; accountUuid?: string; plan?: string } | null>,
  accountId?: string,
): Promise<ClaudeAccount> {
  const p = await fetchProfile(token).catch(() => null);
  const replaced = accountId ? accounts.replaceClaudeToken(accountId, token, p ?? {}) : null;
  if (replaced) return replaced;
  return accounts.addClaude({ token, label: label.trim() || p?.email || '', ...(p?.email ? { email: p.email } : {}), ...(p?.accountUuid ? { accountUuid: p.accountUuid } : {}), ...(p?.plan ? { plan: p.plan } : {}) });
}
