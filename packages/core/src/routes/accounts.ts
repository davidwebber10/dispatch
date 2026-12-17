import { isHostedBox } from '../os/hosted-mode.js';
import type { Response, Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import type { ClaudeLoginService } from '../auth/claude-login.js';
import type { CodexLoginService } from '../auth/codex-login.js';
import type { AccountsStore } from '../auth/accounts.js';
import { ACCOUNT_PROVIDERS, ACCOUNT_PROVIDER_SPECS, isAccountProvider, type AccountProvider } from '../providers/account-providers.js';
import { harnessCapabilities } from '../providers/capabilities.js';
import { clientMessage } from '../http/client-message.js';
import { nextReadAfter, type UsageReadResult } from '../limits/claude-usage.js';
import type { CodexSignOutResult } from '../auth/codex-signout.js';
import { AGY_LOGIN_MSG, type AgyLogin } from '../auth/agy-login.js';
import { ownerOnlyStrictRead } from '../auth/owner-read-proof.js';
import { privsep } from '../privsep/config.js';
import { currentProfile } from '../os/profile.js';

/** A thread pinned to an account, as the delete notice lists it. */
export interface PinnedThread { id: string; label: string; sessionId: string }
export interface AccountsRouteExtras {
  /** The Claude profile (email, plan) behind an account's token; null when it cannot be read. */
  claudeProfile?: (accountId: string) => Promise<{ email?: string; plan?: string } | null>;
  threads?: {
    pinnedTo: (provider: AccountProvider, accountId: string) => PinnedThread[];
    /** Drop the pin from every thread of the account; returns how many. They use the default next start. */
    unpin: (provider: AccountProvider, accountId: string) => number;
  };
  /** The device-code sign-in for an added Codex account (2026-11-07). Absent: those routes answer 501. */
  codexLogin?: Pick<CodexLoginService, 'start' | 'status' | 'cancel'>;
  /** Sign the CLI's own Codex login out (hosted box, codex-signout-v1; auth/codex-signout.ts). Absent: 501. */
  codexSignOut?: () => Promise<CodexSignOutResult>;
  /**
   * The in-app sign-in of Antigravity (auth/agy-login.ts), the daemon's one instance, shared with the
   * Setup screen (plan 2026-12-08 Task 13). Absent: the account sign-in routes answer 501.
   */
  agyLogin?: Pick<AgyLogin, 'start' | 'status' | 'submit' | 'cancel'>;
  /** The environment of a thread of an added Antigravity account (its home folder made first). */
  agyEnv?: (accountId: string) => Record<string, string>;
  /** Whether an added Antigravity account is signed in (`agy models` with its environment). */
  agySignedIn?: (accountId: string) => Promise<boolean | 'unknown'>;
  /** Called when an Antigravity account signs in, is removed, or becomes default (invalidates cached `agy models`). */
  onAgyAuthChanged?: () => void;
  /** The clock (tests). */
  now?: () => number;
  /** How long the list waits for a profile or a sign-in check (tests). */
  profileWaitMs?: number;
}
const PROFILE_TTL_MS = 10 * 60_000;
const PROFILE_WAIT_MS = 3_000;
/** After how long the kept answer "is this Antigravity account signed in" is checked again (after the answer): `agy models` takes a process. */
const AGY_SIGNED_IN_TTL_MS = 30_000;

const isProvider = isAccountProvider;
/**
 * The providers that take a new account on this daemon (the provider table says which). Under
 * privilege separation an Antigravity account is not offered: its home folder is made of links that
 * the daemon would write below a folder the agent owns (as `writeGrokHome`, which writes none there).
 * Under the business profile neither (review A11b): its sign-in routes are refused there
 * (profile/business-routes.ts), so an added account could never sign in.
 */
const addableNow = (p: AccountProvider): boolean => ACCOUNT_PROVIDER_SPECS[p].addable && !(p === 'agy' && (privsep() || currentProfile() === 'business'));

/**
 * Accounts per harness (docs/superpowers/specs/2026-11-06-multi-account-design.md). Owner only
 * (policyRouter's default): a thread key may not list or change logins.
 *
 *   GET    /api/accounts                      every account of the four providers (claude, codex,
 *                                             grok, agy), no tokens; `addable` lists the providers
 *                                             that take a new account (the provider table)
 *   POST   /api/accounts/claude/login { label, accountId? } start the headless login for a NEW Claude
 *                                             account, or with `accountId` "Sign in again" for that saved
 *                                             account: its token is replaced in place
 *                                             (finish with POST /api/claude-auth/login/code)
 *                                             `kind: "folder"` (a local install, spec 2026-11-24): the new
 *                                             account is signed in with `claude auth login` in a folder
 *                                             of its own and keeps its claude.ai connectors. "Sign in
 *                                             again" follows the kind of the account.
 *   POST   /api/accounts/claude/:id/check     "Check again": read that account's usage and profile now
 *   POST   /api/accounts/:provider { label }  a new account folder (not signed in yet) for a provider
 *                                             that the table calls addable (codex, grok); 404 else
 *   POST   /api/accounts/codex/:id/login      sign it in (or again): `codex login --device-auth`
 *                                             in its folder; answers the link and one-time code
 *   GET    /api/accounts/codex/:id/login      that attempt (poll); idle/complete when none runs
 *   DELETE /api/accounts/codex/:id/login      abandon the attempt
 *   PUT    /api/accounts/:provider/default { id }
 *   DELETE /api/accounts/:provider/:id       { unpinned, kept? }: `kept` { dir, count } names the folder
 *                                             that holds what threads wrote in an Antigravity account's home
 *   DELETE /api/accounts/codex/cli             on a hosted box: sign the CLI's own Codex login out
 *                                             (codex-signout-v1). 409 while a Codex thread works.
 *   POST   /api/accounts/agy/:id/login         sign an added Antigravity account in (plan 2026-12-08):
 *                                             `agy acp --login` with its HOME; answers the Google link
 *   POST   /api/accounts/agy/:id/login/code { code, id? }  the code of that account's attempt
 *   GET    /api/accounts/agy/:id/login         { session }: that account's attempt, or null
 *   DELETE /api/accounts/agy/:id/login         end that account's attempt
 *                                             The four answer the CLI login 400, an unknown id 404, and
 *                                             501 with no sign-in service; strictly the owner's, as the
 *                                             Setup screen's sign-in routes (routes/setup.ts).
 */
export function createAccountsRouter(accounts: AccountsStore, claudeLogin: ClaudeLoginService, extras: AccountsRouteExtras = {}): Router {
  const router = policyRouter();
  // Claude profiles (email, plan) learned for the list, by account id: the CLI login's is never
  // stored, an added account's is written back. A miss waits before it is asked again (W1-H): the
  // same rule as the usage read (nextReadAfter), by what the gauge learned about the sign-in. A
  // refused sign-in (a `claude setup-token` token: 403 for scope) waits 6 hours, not 2 minutes;
  // any other miss 4, 8, 16 and at most 30 minutes. A new token or "Check again" asks at once.
  const now = extras.now ?? Date.now;
  const waitMs = extras.profileWaitMs ?? PROFILE_WAIT_MS;
  // Whether each added Antigravity account is signed in, by account id (review A10). The list answers
  // at once with the kept answer (none yet: no `signedIn`), and a check older than AGY_SIGNED_IN_TTL_MS,
  // or none, starts AFTER the answer: `agy models` is a process, and the list must not wait for it.
  // One check at a time for an account.
  const agySignedIn = new Map<string, { at: number; value: boolean | 'unknown' }>();
  const agyChecking = new Set<string>();
  // A sign-in (or a removal) forgets the kept answer; a check that started before it writes nothing.
  const agyGen = new Map<string, number>();
  const forgetAgy = (id: string): void => { agySignedIn.delete(id); agyGen.set(id, (agyGen.get(id) ?? 0) + 1); };
  const agyKeptSignedIn = (id: string): { value: boolean | 'unknown' | null; stale: boolean } => {
    const hit = agySignedIn.get(id);
    return { value: hit ? hit.value : null, stale: !hit || now() - hit.at >= AGY_SIGNED_IN_TTL_MS };
  };
  const agyCheckLater = (id: string): void => {
    const check = extras.agySignedIn;
    if (!check || agyChecking.has(id)) return;
    agyChecking.add(id);
    const gen = agyGen.get(id) ?? 0;
    setImmediate(() => {
      void check(id).catch(() => 'unknown' as const).then((value) => {
        // An account removed, or signed in, meanwhile keeps no answer from before.
        if (accounts.has('agy', id) && (agyGen.get(id) ?? 0) === gen) agySignedIn.set(id, { at: now(), value });
      }).finally(() => agyChecking.delete(id));
    });
  };
  const profiles = new Map<string, { at: number; p: { email?: string; plan?: string } | null; failures: number; retryAt: number; stamp: string | null }>();
  const missOf = (id: string): UsageReadResult => {
    const state = accounts.claudeUsageAccess(id)?.state;
    return state === 'sign-in-needed' || state === 'not-available' ? { ok: false, reason: 'forbidden' }
      : state === 'rate-limited' ? { ok: false, reason: 'rate-limited' } : { ok: false, reason: 'network' };
  };
  const claudeProfileOf = async (id: string) => {
    const hit = profiles.get(id);
    const stamp = accounts.claudeTokenStamp(id);
    const sameToken = !!hit && hit.stamp === stamp;
    if (hit && sameToken && (hit.p ? now() - hit.at < PROFILE_TTL_MS : now() < hit.retryAt)) return hit.p;
    const p = extras.claudeProfile ? await extras.claudeProfile(id).catch(() => null) : null;
    const at = now();
    const failures = p ? 0 : (hit && sameToken && !hit.p ? hit.failures : 0) + 1;
    profiles.set(id, { at, p, failures, retryAt: p ? at : nextReadAfter(missOf(id), failures, at), stamp });
    return p;
  };

  router.get('/', async (_req, res) => {
    const v = accounts.view();
    const count = (provider: AccountProvider, id: string) => (extras.threads ? { threadCount: extras.threads.pinnedTo(provider, id).length } : {});
    // Who each account is (2026-11-06): Codex from its login file; Claude from the profile call,
    // bounded so a slow network never holds the list.
    const codex = v.codex.map((a) => {
      const who = accounts.codexIdentity(a.id);
      return { ...a, ...(who?.email && !a.email ? { email: who.email } : {}), ...(who?.plan && !a.plan ? { plan: who.plan } : {}), signedIn: a.isCli ? undefined : accounts.codexSignedIn(a.id), ...count('codex', a.id) };
    });
    const claude = await Promise.all(v.claude.map(async (a) => {
      const need = !a.email || !a.plan;
      const p = need ? await Promise.race([claudeProfileOf(a.id), new Promise<null>((r) => setTimeout(() => r(null), waitMs).unref?.())]) : null;
      // An account with a login folder on a local install: Claude Code's own answer for that folder,
      // so the page can say "Not signed in" and offer the sign-in again. No answer: nothing is said.
      const folder = claudeLogin.offersFolderLogin === true ? accounts.claudeConfigDir(a.id) : null;
      const st = folder ? await Promise.race([claudeLogin.cliStatus({ configDir: folder }).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), waitMs).unref?.())]) : null;
      return { ...a, ...(p?.email && !a.email ? { email: p.email } : {}), ...(p?.plan && !a.plan ? { plan: p.plan } : {}), ...(st ? { signedIn: st.loggedIn === true } : {}), ...count('claude', a.id) };
    }));
    // Grok and Antigravity (spec 2026-12-08): as Codex, without the identity read.
    const grok = v.grok.map((a) => ({ ...a, signedIn: a.isCli ? undefined : accounts.signedIn('grok', a.id), ...count('grok', a.id) }));
    // An added Antigravity account: the kept answer of `agy models` with its HOME (review A10); an old or
    // absent one is checked after this answer. No answer, or one not known: nothing is said. The CLI
    // login is the Setup screen's to check.
    const toCheck: string[] = [];
    const agy = v.agy.map((a) => {
      if (a.isCli) return { ...a, ...count('agy', a.id) };
      const kept = agyKeptSignedIn(a.id);
      if (kept.stale) toCheck.push(a.id);
      return { ...a, ...(typeof kept.value === 'boolean' ? { signedIn: kept.value } : {}), ...count('agy', a.id) };
    });
    // `claudeFullSignIn`: "Add account" can offer a sign-in that keeps the claude.ai connectors (a local install).
    // `addable`: the providers that offer "Add account…" (the provider table says which).
    const addable = ACCOUNT_PROVIDERS.filter(addableNow);
    // `prettyOnCliLogin`: the thread types whose Pretty threads share one process, on the CLI login (Codex). Not
    // a type whose Pretty is off on this server: its saved Pretty threads run in the CLI, on the account they name.
    const prettyOnCliLogin = harnessCapabilities().filter((h) => h.features.sharedPrettyProcess && h.modes.includes('pretty')).map((h) => h.type);
    res.json({ ...v, claude, codex, grok, agy, claudeFullSignIn: claudeLogin.offersFolderLogin === true, addable, prettyOnCliLogin });
    for (const id of toCheck) agyCheckLater(id);
  });

  router.patch('/:provider/:id', (req, res) => {
    const { provider, id } = req.params;
    if (!isProvider(provider)) return void res.status(404).json({ error: 'unknown provider' });
    const label = typeof req.body?.label === 'string' ? req.body.label : '';
    try {
      if (!accounts.has(provider, id)) return void res.status(404).json({ error: 'unknown account' });
      accounts.rename(provider, id, label);
      res.json(accounts.view());
    } catch (err) { res.status(400).json({ error: clientMessage(err) }); }
  });

  router.get('/:provider/:id/threads', (req, res) => {
    const { provider, id } = req.params;
    if (!isProvider(provider)) return void res.status(404).json({ error: 'unknown provider' });
    res.json(extras.threads?.pinnedTo(provider, id) ?? []);
  });

  router.post('/claude/login', async (req, res) => {
    const label = typeof req.body?.label === 'string' ? req.body.label : '';
    // "Sign in again" (W1-H): the login is for one saved account, whose token it replaces.
    const accountId = typeof req.body?.accountId === 'string' && req.body.accountId ? req.body.accountId : undefined;
    if (accountId === 'cli') return void res.status(400).json({ error: 'the CLI login is signed in on its own computer (claude)' });
    if (accountId && !accounts.has('claude', accountId)) return void res.status(404).json({ error: 'unknown account' });
    // A full sign-in (spec 2026-11-24): a new account that asks for it, or "Sign in again" for an
    // account that has a folder. The kind of an existing account wins over the request. A hosted
    // box (the clean login) signs every account in that way by itself.
    const wantsFolder = accountId ? accounts.claudeConfigDir(accountId) !== null : req.body?.kind === 'folder';
    const folder = wantsFolder && !claudeLogin.usesCleanLogin;
    if (folder && claudeLogin.offersFolderLogin !== true) return void res.status(400).json({ error: 'This Dispatch cannot make a full sign-in.' });
    try {
      res.json(await (folder ? claudeLogin.startForAccount(label, accountId, undefined, { folder: true })
        : accountId ? claudeLogin.startForAccount(label, accountId) : claudeLogin.startForAccount(label)));
    } catch (err) { res.status(500).json({ error: clientMessage(err) }); }
  });

  // "Check again" (W1-H): forget the profile wait and ask the gauge for a usage read now.
  router.post('/claude/:id/check', (req, res) => {
    const { id } = req.params;
    if (!accounts.has('claude', id)) return void res.status(404).json({ error: 'unknown account' });
    profiles.delete(id);
    accounts.checkUsage(id);
    res.status(202).json({ ok: true });
  });

  // A new folder account (Codex, Grok; plan 2026-12-08 Task 9): its folder, not signed in yet.
  // Only a provider that the table calls addable and that keeps a folder; Claude adds through its login.
  router.post('/:provider', (req, res) => {
    const { provider } = req.params;
    if (!isProvider(provider) || provider === 'claude' || !addableNow(provider)) return void res.status(404).json({ error: 'unknown provider' });
    const label = typeof req.body?.label === 'string' ? req.body.label : '';
    const a = accounts.addFolderAccount(provider, label);
    res.status(201).json({ id: a.id, label: a.label });
  });

  // A Codex account signs in with the device-code flow, which works from any device: the
  // browser flow's callback goes to 127.0.0.1 on whichever machine opened the link
  // (see auth/codex-login.ts). This is also "Sign in again" for an account with no login.
  const codexAccount = (id: string, res: Response): string | null => {
    // A hosted box has no terminal to run `codex login` in: its CLI login is signed in here, with the
    // device code, in the box's own CODEX_HOME (box defect #7). A local install keeps the refusal.
    if (id === 'cli') {
      if (!isHostedBox()) { res.status(400).json({ error: 'the CLI login is signed in on its own computer (codex login)' }); return null; }
      if (!extras.codexLogin) { res.status(501).json({ error: 'this daemon cannot sign Codex accounts in' }); return null; }
      return accounts.codexHomeOrCli('cli');
    }
    const home = accounts.codexHome(id);
    if (!home) { res.status(404).json({ error: 'unknown account' }); return null; }
    if (!extras.codexLogin) { res.status(501).json({ error: 'this daemon cannot sign Codex accounts in' }); return null; }
    return home;
  };
  router.post('/codex/:id/login', async (req, res) => {
    const home = codexAccount(req.params.id, res);
    if (!home) return;
    try { res.json(await extras.codexLogin!.start(req.params.id, home)); } catch (err) { res.status(500).json({ error: clientMessage(err) }); }
  });
  router.get('/codex/:id/login', (req, res) => {
    const home = codexAccount(req.params.id, res);
    if (!home) return;
    const s = extras.codexLogin!.status(req.params.id);
    res.json(s ?? { accountId: req.params.id, status: accounts.codexSignedIn(req.params.id) ? 'complete' : 'idle', url: null, code: null, error: null, createdAt: null });
  });
  router.delete('/codex/:id/login', (req, res) => {
    if (!codexAccount(req.params.id, res)) return;
    extras.codexLogin!.cancel(req.params.id);
    res.status(204).end();
  });

  // An added Antigravity account signs in here with the Google link and a code (auth/agy-login.ts),
  // with that account's HOME, so the login lands in its folder. The answers carry a sign-in link,
  // so even the read is strictly the owner's (as routes/setup.ts).
  const agyAccount = (id: string, res: Response): boolean => {
    if (id === 'cli') { res.status(400).json({ error: 'the CLI login signs in under Settings → Setup' }); return false; }
    if (!accounts.accountDir('agy', id)) { res.status(404).json({ error: 'unknown account' }); return false; }
    if (!extras.agyLogin || !extras.agyEnv) { res.status(501).json({ error: 'this daemon cannot sign Antigravity accounts in' }); return false; }
    return true;
  };
  router.post('/agy/:id/login', ownerOnlyStrict, async (req, res) => {
    const id = String(req.params.id);
    if (!agyAccount(id, res)) return;
    forgetAgy(id);
    try { res.json(await extras.agyLogin!.start({ accountId: id, env: extras.agyEnv!(id) })); } catch (err) { res.status(500).json({ error: clientMessage(err) }); }
  });
  router.post('/agy/:id/login/code', ownerOnlyStrict, async (req, res) => {
    const id = String(req.params.id);
    if (!agyAccount(id, res)) return;
    // Only this account's own attempt takes the code: never the CLI login's, never another account's.
    const mine = extras.agyLogin!.status(id);
    const sessionId = typeof req.body?.id === 'string' && req.body.id ? req.body.id : mine?.id;
    if (!mine || mine.status !== 'awaiting_code' || sessionId !== mine.id) return void res.status(400).json({ error: AGY_LOGIN_MSG.notWaiting });
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    try {
      const s = await extras.agyLogin!.submit(code, sessionId);
      forgetAgy(id);
      extras.onAgyAuthChanged?.();
      res.json(s);
    } catch (err) { res.status(400).json({ error: (err as Error).message }); }
  });
  router.get('/agy/:id/login', ownerOnlyStrictRead, (req, res) => {
    const id = String(req.params.id);
    if (!agyAccount(id, res)) return;
    res.json({ session: extras.agyLogin!.status(id) });
  });
  router.delete('/agy/:id/login', ownerOnlyStrict, (req, res) => {
    const id = String(req.params.id);
    if (!agyAccount(id, res)) return;
    extras.agyLogin!.cancel(id);
    res.status(204).end();
  });

  router.put('/:provider/default', (req, res) => {
    const { provider } = req.params;
    if (!isProvider(provider)) return void res.status(404).json({ error: 'unknown provider' });
    const id = typeof req.body?.id === 'string' ? req.body.id : '';
    try {
      accounts.setDefault(provider, id);
      if (provider === 'agy') extras.onAgyAuthChanged?.();
      res.json(accounts.view().defaults);
    } catch (err) { res.status(400).json({ error: clientMessage(err) }); }
  });

  router.delete('/:provider/:id', async (req, res) => {
    const { provider, id } = req.params;
    if (!isProvider(provider)) return void res.status(404).json({ error: 'unknown provider' });
    // The CLI's own Codex login on a hosted box: the person signs out of it here (there is no terminal
    // to run `codex logout` in). A local install keeps the refusal: the login is its computer's.
    if (provider === 'codex' && id === 'cli' && isHostedBox()) {
      if (!extras.codexSignOut) return void res.status(501).json({ error: 'this daemon cannot sign Codex out' });
      try {
        const r = await extras.codexSignOut();
        if (!r.ok) return void res.status(r.status).json({ error: r.error });
        return void res.json({ signedIn: false });
      } catch (err) { return void res.status(500).json({ error: clientMessage(err) }); }
    }
    try {
      // The saved login came from the old single-login file. The file goes first: if it cannot be
      // deleted the account stays and the owner is told, because a token left on disk still reaches
      // processes and makes the account again at the next start (issue 185).
      if (provider === 'claude' && id === 'saved' && accounts.has('claude', 'saved')) {
        try { claudeLogin.forgetSavedToken(); }
        catch (err) {
          console.error('[accounts] the saved login was not removed: its token file could not be deleted:', (err as NodeJS.ErrnoException)?.code ?? 'error');
          return void res.status(500).json({ error: 'The saved login was not removed: its token file could not be deleted. Check the permissions of the Dispatch data folder, then try again.' });
        }
      }
      // An account with a login folder on a local install: Claude Code signs the folder out first. On
      // macOS its credential is in the keychain, so deleting the folder alone would leave it there.
      const folder = provider === 'claude' ? accounts.claudeConfigDir(id) : null;
      if (folder) {
        // A folder that stays signed in keeps its account, so the removal can be tried again.
        try { await claudeLogin.signOutAccountFolder?.(folder); }
        catch (err) { return void res.status(500).json({ error: `The account was not removed. ${clientMessage(err)}` }); }
      }
      // An Antigravity account's sign-in that still waits ends with it: its folder goes now.
      if (provider === 'agy' && accounts.has('agy', id)) { try { extras.agyLogin?.cancel(id); } catch { /* best effort */ } forgetAgy(id); extras.onAgyAuthChanged?.(); }
      const removed = accounts.remove(provider, id);
      if (!removed) return void res.status(404).json({ error: 'unknown account' });
      // Its threads lose the pin and run on the default from their next start (what the notice said).
      const unpinned = extras.threads?.unpin(provider, id) ?? 0;
      // `kept` (review A4): the files that threads wrote in an Antigravity account's home, moved out first.
      res.json({ unpinned, ...(removed.kept ? { kept: removed.kept } : {}) });
    } catch (err) { res.status(400).json({ error: clientMessage(err) }); }
  });

  return router;
}
