import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, SignIn, UserSwitch, WarningCircle } from '@phosphor-icons/react';
import type { Account, Terminal } from '../../../api/types';
import { api } from '../../../api/client';
import { useTabs } from '../../../stores/tabs';
import type { SignedInAccount } from '../../endless/ClaudeLogin';
import { useAccounts, accountProviderOf, threadAccount } from '../../../stores/accounts';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { AccountSwitchModal } from '../../common/AccountSwitchModal';
import { HARNESSES, IN_APP_SIGN_IN } from '../../../lib/harnesses';
import { signInFlowOf, SignInFlowBody, noteSignedIn, openCliSignInThread } from './signInFlow';
import type { AuthRequired } from './useStructuredChat';
import { fontVar } from '../../../lib/fontSize';
import { can } from '../../../lib/profile';
import { usesPlainWording } from '../../../lib/hostContext';
import { useNavigation } from '../../../stores/navigation';
import { signInKey, useSignInRecovered } from '../../../stores/signInRecovered';

type Phase = 'idle' | 'signing-in' | 'cli-thread' | 'signed-in';

import { CliAppSignIn } from '../../setup/LazyCliSetup';
/**
 * The Pretty card for a signed-out or expired login (system/auth_required), shown in place of the
 * raw error. "<Account> is signed out", then one primary action, Sign in, and a secondary one,
 * Switch account. Sign in opens the EXISTING flow for that login, never a new one:
 *   Claude, an added account → the headless `claude setup-token` flow for it (POST /api/accounts/claude/login,
 *                              which now replaces that account's token instead of adding a twin)
 *   Claude, the CLI login    → the daemon's own headless login (POST /api/claude-auth/login)
 *   Codex, an added account  → the device code (CodexLogin, POST /api/accounts/codex/:id/login)
 *   Codex CLI login, Grok, OpenCode → the CLI's own sign-in thread ("Sign in — <Harness>", lib/cliSignIn)
 *   Grok, an added account → that account's sign-in thread ("Sign in — Grok (<name>)", its GROK_AUTH_PATH)
 * Switch account opens the existing AccountSwitchModal (each harness whose account list the daemon sends).
 *
 * A Claude sign-in can land in ANOTHER account: a `setup-token` sign-in cannot repair the CLI login, so it makes
 * an account of its own. This thread keeps its saved account, so Retry would fail again. The card then offers one
 * button that moves this thread, and Retry comes after the move. It never moves a thread by itself.
 *
 * `auth.accountUnknown` (no event from the daemon, after its restart): the last turn failed on a login, and nobody
 * knows which one. The thread's account can be a good one by now, so the card names no account as signed out,
 * always shows the error itself, and offers Retry from the start.
 *
 * Retry is a button, not automatic: the failed message may have half-run, an added account's new
 * token is saved a moment after the flow reports done, and a CLI sign-in finishes in another thread
 * Dispatch cannot see end. The card goes away when a turn succeeds (useStructuredChat).
 */
export function SignedOutCard({ tab, auth, onRetry }: { tab: Terminal; auth: AuthRequired; onRetry: () => void }) {
  const isMobile = useIsMobile();
  const view = useAccounts((s) => s.view);
  useEffect(() => { if (!view) void useAccounts.getState().load(); }, [view]);
  // A harness with accounts whose list the daemon sent (an older daemon sends no `grok` or `agy`).
  const typeProvider = accountProviderOf(tab.type);
  const provider = typeProvider && view?.[typeProvider] ? typeProvider : null;
  const accounts = (provider && view ? view[provider] : undefined) ?? [];
  const signedOut = auth.accountId ? accounts.find((a) => a.id === auth.accountId) : undefined;
  const current = threadAccount(view, tab);
  const harness = HARNESSES.find((h) => h.type === tab.type);
  const harnessLabel = harness?.label ?? tab.type;
  // Review A1: the frame names an added account. That account is the sign-in target, with or without
  // the list: a sign-in that falls back to the CLI login would sign the second account in over the first.
  const frameAccountId = typeProvider && auth.accountId && auth.accountId !== 'cli' ? auth.accountId : null;
  // The list was loaded before that account was added (an add in another window): load it again, once.
  const stale = !!(frameAccountId && provider && !signedOut);
  const [staleChecked, setStaleChecked] = useState(false);
  useEffect(() => {
    if (!stale || staleChecked) return;
    void useAccounts.getState().reload().finally(() => setStaleChecked(true));
  }, [stale, staleChecked]);
  // A frame with no account and no list yet: the target is not known, so no sign-in is offered.
  const waitingForList = !!typeProvider && !frameAccountId && !view;
  const who = provider ? signedOut?.label ?? current?.label ?? harnessLabel : harnessLabel;
  // The thread was moved to another account since the failure (Switch account). A stale list is
  // not a move until it has loaded again.
  const moved = !!(provider && auth.accountId && current && current.id !== auth.accountId) && !(stale && !staleChecked);
  const [phase, setPhase] = useState<Phase>('idle');
  const [switching, setSwitching] = useState(false);
  // The account the sign-in landed in, when that is not the account this thread runs on.
  const [landed, setLanded] = useState<SignedInAccount | null>(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A sign-in of this account finished after the failure the card shows (here, in another thread, or in
  // Settings, also while this card was not on screen). A frame without a failure time (an older daemon)
  // counts from the moment this card appeared.
  const mountedAt = useRef(Date.now());
  // The account this card is about. With no known failed account: the thread's own, and none until the list is here.
  const aboutId = auth.accountId ?? (auth.accountUnknown ? current?.id : undefined);
  const key = auth.accountUnknown && !aboutId ? '' : signInKey(auth.provider, aboutId);
  const recoveredAt = useSignInRecovered((s) => s.at[key]);
  const recovered = recoveredAt !== undefined && recoveredAt > (auth.at ?? mountedAt.current);

  // The added account the sign-in is for (absent: the CLI login): the account that failed (from the
  // list, or a stand-in with its id when the list does not hold it), or for a frame with no account
  // the thread's own account.
  const addedAccount: Account | undefined = (() => {
    if (frameAccountId) return signedOut ?? { id: frameAccountId, label: `${harnessLabel} account`, isCli: false, addedAt: null };
    const a = current && !auth.accountId ? accounts.find((x) => x.id === current.id) : undefined;
    return a && !a.isCli ? a : undefined;
  })();
  // The EXISTING flow for this login (signInFlow.tsx, shared with Chat's sign-in pill).
  const flow = signInFlowOf(tab.type, addedAccount ?? signedOut);

  // Plain wording (hosted, or the business preview): "Your Claude account is not connected." and a
  // Connect button; the CLI's own words stay for a developer only. Without the CLI there is no
  // sign-in shell: a login that needs one goes to Settings > Accounts instead.
  const plain = usesPlainWording();
  const cli = can('threads.cli');
  const cliName = HARNESSES.find((h) => h.type === tab.type)?.provider;
  const inAppSignIn = !!cliName && IN_APP_SIGN_IN.includes(cliName);
  const signIn = async () => {
    setError(null);
    if (flow !== 'cli-thread') { setPhase('signing-in'); return; }
    if (!cli) { useNavigation.getState().navigate({ view: 'settings', section: 'accounts' }); return; }
    try {
      // An added account (a Grok account, plan 2026-12-08 Task 10): its own sign-in thread, which runs the
      // login with that account's environment. The CLI login keeps the plain sign-in thread.
      await openCliSignInThread(tab.sessionId, tab.type, addedAccount ? { id: addedAccount.id, label: addedAccount.label } : undefined);
      setPhase('cli-thread');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start the sign-in.');
    }
  };

  const moveTo = async (account: SignedInAccount) => {
    if (moving) return;
    setMoving(true);
    setError(null);
    try {
      await api.switchAccount(tab.id, account.id);
      await useTabs.getState().loadTabs(tab.sessionId); // the thread's new account: the card then offers Retry
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not move this thread.');
    } finally { setMoving(false); }
  };

  const solid: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, height: isMobile ? 40 : 32, padding: '0 14px', background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)', font: 'inherit', fontSize: fontVar(13), fontWeight: 600, cursor: 'pointer' };
  const ghost: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, height: isMobile ? 40 : 32, padding: '0 14px', background: 'transparent', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', font: 'inherit', fontSize: fontVar(13), cursor: 'pointer' };
  const switchBtn = provider && <button type="button" onClick={() => setSwitching(true)} style={ghost}><UserSwitch size={14} weight="bold" />Switch account</button>;
  const retryBtn = <button type="button" onClick={onRetry} style={solid}><ArrowClockwise size={14} weight="bold" />Retry</button>;
  const retryGhost = <button type="button" onClick={onRetry} style={ghost}><ArrowClockwise size={14} weight="bold" />Retry</button>;

  let body: React.ReactNode;
  if (moved) {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>This thread now runs on {current!.label}. Retry sends your last message again.</span>
        <div>{retryBtn}</div>
      </>
    );
  } else if (landed && landed.id !== (current?.id ?? auth.accountId ?? 'cli')) {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>
          Signed in to “{landed.label}”. This thread still runs on “{current?.label ?? who}”{auth.accountUnknown ? '. Move it to use the new sign-in.' : ', which is signed out. Move it first, then retry.'} It keeps its conversation.
        </span>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" disabled={moving} onClick={() => void moveTo(landed)} style={{ ...solid, height: 'auto', minHeight: solid.height, padding: '6px 14px', textAlign: 'left', opacity: moving ? 0.6 : 1 }}>
            <UserSwitch size={14} weight="bold" style={{ flexShrink: 0 }} />{moving ? 'Moving…' : `Move this thread to “${landed.label}”`}
          </button>
          {auth.accountUnknown && retryGhost}
          {switchBtn}
        </div>
      </>
    );
  } else if (phase === 'signed-in' || (recovered && phase === 'idle')) {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>Signed in. Retry sends your last message again.</span>
        <div>{retryBtn}</div>
      </>
    );
  } else if (waitingForList) {
    // The account of the thread is not known yet: no sign-in control until the list is here (Review A1).
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>Loading accounts…</span>
        {auth.accountUnknown && <div>{retryBtn}</div>}
      </>
    );
  } else if (inAppSignIn && cli) {
    // A CLI that signs in inside the app (lib/harnesses.ts IN_APP_SIGN_IN: Antigravity), with a link and a code: no sign-in thread.
    // An added account signs in with its own routes (its HOME; plan 2026-12-08 Task 14), the CLI login as before.
    body = (
      <>
        <CliAppSignIn key={addedAccount?.id ?? 'cli'} provider={cliName!} label={harnessLabel} {...(addedAccount ? { accountId: addedAccount.id } : {})} onDone={() => { useSignInRecovered.getState().mark(auth.provider, aboutId); setPhase('signed-in'); }} />
        <div>{retryBtn}</div>
      </>
    );
  } else if (phase === 'cli-thread') {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>
          Finish the sign-in in the “Sign in — {harnessLabel}” thread, then come back and retry.
        </span>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{retryBtn}<button type="button" onClick={() => setPhase('idle')} style={ghost}>Back</button></div>
      </>
    );
  } else if (phase === 'signing-in' && flow !== 'cli-thread') {
    const done = (account?: SignedInAccount) => {
      // The account that signed in hears it, so a card of the login that is still signed out never says "Signed in".
      noteSignedIn(auth.provider, account?.id ?? aboutId);
      setLanded(account ?? null);
      setPhase('signed-in');
    };
    body = <SignInFlowBody flow={flow} account={addedAccount ?? signedOut} onDone={done} onCancel={() => setPhase('idle')} />;
  } else {
    body = (
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {auth.accountUnknown && retryBtn}
        <button type="button" onClick={() => void signIn()} style={auth.accountUnknown ? ghost : solid}><SignIn size={14} weight="bold" />{plain ? 'Connect' : 'Sign in'}</button>
        {switchBtn}
      </div>
    );
  }

  const title = auth.accountUnknown
    ? (plain ? 'The last message failed on the sign-in.' : 'The last turn failed on the login')
    : (plain ? `${who} is not connected.` : `${who} is signed out`);
  return (
    <div role="group" aria-label={auth.accountUnknown ? 'Sign-in problem' : 'Signed out'} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: isMobile ? 14 : 12, border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-lg)', background: 'var(--color-elevated)', maxWidth: 520 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <WarningCircle size={18} weight="fill" color="var(--color-status-yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: fontVar(isMobile ? 15 : 14), fontWeight: 600, color: 'var(--color-text-primary)' }}>{title}</span>
          {(!plain || cli || auth.accountUnknown) && <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)', overflowWrap: 'anywhere' }}>{auth.reason}</span>}
        </div>
      </div>
      {body}
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</span>}
      {auth.detail && cli && (
        <details style={{ fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' }}>
          <summary style={{ cursor: 'pointer' }}>What the CLI said</summary>
          <span style={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>{auth.detail}</span>
        </details>
      )}
      {switching && <AccountSwitchModal tab={tab} onClose={() => setSwitching(false)} />}
    </div>
  );
}
