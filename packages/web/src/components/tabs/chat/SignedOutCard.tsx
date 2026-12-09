import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, SignIn, UserSwitch, WarningCircle } from '@phosphor-icons/react';
import type { Terminal } from '../../../api/types';
import { useAccounts, accountProviderOf, threadAccount } from '../../../stores/accounts';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { AccountSwitchModal } from '../../common/AccountSwitchModal';
import { HARNESSES } from '../../../lib/harnesses';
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
  const who = provider ? signedOut?.label ?? current?.label ?? harnessLabel : harnessLabel;
  // The thread was moved to another account since the failure (Switch account).
  const moved = !!(provider && auth.accountId && current && current.id !== auth.accountId);
  const [phase, setPhase] = useState<Phase>('idle');
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A sign-in of this account finished after the failure the card shows (here, in another thread, or in
  // Settings, also while this card was not on screen). A frame without a failure time (an older daemon)
  // counts from the moment this card appeared.
  const mountedAt = useRef(Date.now());
  const key = signInKey(auth.provider, auth.accountId);
  const recoveredAt = useSignInRecovered((s) => s.at[key]);
  const recovered = recoveredAt !== undefined && recoveredAt > (auth.at ?? mountedAt.current);

  // The EXISTING flow for this login (signInFlow.tsx, shared with Chat's sign-in pill).
  const flow = signInFlowOf(tab.type, signedOut);

  // Plain wording (hosted, or the business preview): "Your Claude account is not connected." and a
  // Connect button; the CLI's own words stay for a developer only. Without the CLI there is no
  // sign-in shell: a login that needs one goes to Settings > Accounts instead.
  const plain = usesPlainWording();
  const cli = can('threads.cli');
  // The added account the sign-in is for (absent: the CLI login): the account that failed, or for a
  // frame with no account the thread's own account.
  const addedAccount = (() => {
    const a = signedOut ?? (current && !auth.accountId ? accounts.find((x) => x.id === current.id) : undefined);
    return a && !a.isCli ? a : undefined;
  })();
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

  const solid: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, height: isMobile ? 40 : 32, padding: '0 14px', background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)', font: 'inherit', fontSize: fontVar(13), fontWeight: 600, cursor: 'pointer' };
  const ghost: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, height: isMobile ? 40 : 32, padding: '0 14px', background: 'transparent', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', font: 'inherit', fontSize: fontVar(13), cursor: 'pointer' };
  const retryBtn = <button type="button" onClick={onRetry} style={solid}><ArrowClockwise size={14} weight="bold" />Retry</button>;

  let body: React.ReactNode;
  if (moved) {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>This thread now runs on {current!.label}. Retry sends your last message again.</span>
        <div>{retryBtn}</div>
      </>
    );
  } else if (phase === 'signed-in' || (recovered && phase === 'idle')) {
    body = (
      <>
        <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>Signed in. Retry sends your last message again.</span>
        <div>{retryBtn}</div>
      </>
    );
  } else if (tab.type === 'antigravity' && cli) {
    // Antigravity signs in here, with a link and a code: no sign-in thread. An added account signs in
    // with its own routes (its HOME; plan 2026-12-08 Task 14), the CLI login as before.
    body = (
      <>
        <CliAppSignIn key={addedAccount?.id ?? 'cli'} provider="agy" label={harnessLabel} {...(addedAccount ? { accountId: addedAccount.id } : {})} onDone={() => { useSignInRecovered.getState().mark(auth.provider, auth.accountId); setPhase('signed-in'); }} />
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
    const done = () => { noteSignedIn(auth.provider, auth.accountId); setPhase('signed-in'); };
    body = <SignInFlowBody flow={flow} account={signedOut} onDone={done} onCancel={() => setPhase('idle')} />;
  } else {
    body = (
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => void signIn()} style={solid}><SignIn size={14} weight="bold" />{plain ? 'Connect' : 'Sign in'}</button>
        {provider && <button type="button" onClick={() => setSwitching(true)} style={ghost}><UserSwitch size={14} weight="bold" />Switch account</button>}
      </div>
    );
  }

  return (
    <div role="group" aria-label="Signed out" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: isMobile ? 14 : 12, border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-lg)', background: 'var(--color-elevated)', maxWidth: 520 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <WarningCircle size={18} weight="fill" color="var(--color-status-yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: fontVar(isMobile ? 15 : 14), fontWeight: 600, color: 'var(--color-text-primary)' }}>{plain ? `${who} is not connected.` : `${who} is signed out`}</span>
          {(!plain || cli) && <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>{auth.reason}</span>}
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
