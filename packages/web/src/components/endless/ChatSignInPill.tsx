import { useEffect, useRef, useState } from 'react';
import { ArrowClockwise, CheckCircle, SignIn, UserSwitch, WarningCircle, X } from '@phosphor-icons/react';
import type { Account, EndlessSignedOutEntry } from '../../api/types';
import { api } from '../../api/client';
import { useEndless } from '../../stores/endless';
import { useAccounts, shortAccountLabel } from '../../stores/accounts';
import { signInKey, useSignInRecovered } from '../../stores/signInRecovered';
import { useNavigation } from '../../stores/navigation';
import { can } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { Modal } from '../common/Modal';
import { ChatAccountSheet, useChatAccount } from './ChatAccount';
import type { SignedInAccount } from './ClaudeLogin';
import { signInFlowOf, SignInFlowBody, noteSignedIn, openCliSignInThread } from '../tabs/chat/signInFlow';

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const typeOf = (provider: EndlessSignedOutEntry['provider']) => (provider === 'codex' ? 'codex' : 'claude-code');

/**
 * Chat's sign-in pill (owner, 2026-11-28: "when Chat gets logged out why can't it just show me a login pill
 * and I click to log back in?"). Under the Chat header, above the messages. The daemon says which accounts
 * are signed out for Chat (its own turn, or threads it started: core endless/signed-out.ts):
 *   signed out → "<Account> is signed out · Sign in", Switch account (Claude: the Chat account picker), X
 *   signed in, threads stopped → "Signed in · Restart N stopped threads", X
 * Sign in opens the EXISTING flow of that account (tabs/chat/signInFlow.tsx, shared with the Pretty
 * "signed out" card). The X tells the daemon to forget the entry until the next failure.
 */
export function ChatSignInPill({ mobile = false }: { mobile?: boolean }) {
  const entries = useEndless((s) => s.signedOut);
  const view = useAccounts((s) => s.view);
  useEffect(() => { if (entries.length && !view) void useAccounts.getState().load(); }, [entries.length, view]);
  const entry = [...entries].sort((a, b) => b.at - a.at)[0];
  const chatAccount = useChatAccount();
  const [signingIn, setSigningIn] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A sign-in that landed in another account than the one that is signed out: what to do next.
  const [landed, setLanded] = useState<string | null>(null);
  const [hidden, setHidden] = useState<string | null>(null);
  const key = entry ? signInKey(entry.provider, entry.accountId) : '';
  const recoveredAt = useSignInRecovered((s) => (key ? s.at[key] : undefined));
  const told = useRef<string | null>(null);

  // A sign-in of this account finished after the failure, somewhere else (a thread's card, Settings): the
  // daemon hears it once, and the pill moves on to the restart.
  useEffect(() => {
    if (!entry?.signedOut || recoveredAt === undefined || recoveredAt <= entry.at) return;
    const mark = `${key}@${recoveredAt}`;
    if (told.current === mark) return;
    told.current = mark;
    void tellSignedIn(entry);
  }, [entry, key, recoveredAt]);

  useEffect(() => { setError(null); setLanded(null); }, [key, entry?.signedOut]);

  if (!entry || hidden === `${key}@${entry.at}`) return null;

  const accounts = view ? view[entry.provider] : [];
  const account = accounts.find((a) => a.id === entry.accountId);
  const short = account ? shortAccountLabel(account.label) : entry.accountId === 'cli' ? 'CLI login' : entry.accountId;
  const who = entry.provider === 'codex' ? `${short} (Codex)` : short;
  // Review A1: an added account is the sign-in target also before the list loads (a stand-in with its
  // id), so a sign-in never falls back to the CLI login's and signs this account in over that one.
  const target: Account | undefined = account ?? (entry.accountId && entry.accountId !== 'cli' ? { id: entry.accountId, label: short, isCli: false, addedAt: null } : undefined);
  const flow = signInFlowOf(typeOf(entry.provider), target);
  const stopped = entry.threads.length;

  async function tellSignedIn(e: EndlessSignedOutEntry) {
    try { useEndless.getState().setSignedOut((await api.endlessSignedOutSignedIn(e.provider, e.accountId)).signedOut); }
    catch (err) { setError(`Signed in, but Dispatch could not update this notice: ${errorText(err)}`); }
  }

  const signIn = async () => {
    setError(null);
    if (flow !== 'cli-thread') { setSigningIn(true); return; }
    // The CLI's own sign-in: a "Sign in — <Harness>" thread in the project of a stopped thread. Without a
    // project (or the CLI), Settings > Accounts.
    const sessionId = entry.threads[0]?.sessionId;
    if (!can('threads.cli') || !sessionId) { useNavigation.getState().navigate({ view: 'settings', section: 'accounts' }); return; }
    try { await openCliSignInThread(sessionId, typeOf(entry.provider), target && !target.isCli ? { id: target.id, label: target.label } : undefined); }
    catch (err) { setError(errorText(err) || 'Could not start the sign-in.'); }
  };

  const done = (account?: SignedInAccount) => {
    setSigningIn(false);
    if (account && account.id !== entry.accountId) {
      // The sign-in made or updated another account (a token cannot repair the CLI login). The stopped threads keep
      // the account they run on, so a restart would fail again. Chat runs on the account it is switched to, else on
      // the default: it works again only if that is the account that signed in. Chat is never switched from here.
      const chatWorks = chatAccount.pinned ? chatAccount.pinned === account.id : account.isDefault;
      noteSignedIn(entry.provider, account.id);
      if (stopped) setLanded(`Signed in to “${account.label}”. ${stopped === 1 ? 'The stopped thread stays' : `The ${stopped} stopped threads stay`} on “${short}”. Open ${stopped === 1 ? 'it' : 'each one'} and use “Switch account” to move it.`);
      else if (chatWorks) void tellSignedIn(entry);
      else setLanded(`Signed in to “${account.label}”. Chat still runs on “${short}”. Use “Switch account” to change it.`);
      return;
    }
    noteSignedIn(entry.provider, entry.accountId); // also answers the "signed out" cards of that account
    told.current = `${key}@${useSignInRecovered.getState().at[key]}`;
    void tellSignedIn(entry);
  };

  const dismiss = () => {
    setHidden(`${key}@${entry.at}`);
    api.endlessSignedOutDismiss(entry.provider, entry.accountId)
      .then((r) => useEndless.getState().setSignedOut(r.signedOut))
      .catch(() => { /* hidden here; the daemon shows it again on the next load */ });
  };

  const restart = async () => {
    setBusy(true);
    setError(null);
    const results = await Promise.allSettled(entry.threads.map((t) => api.relaunchTerminal(t.id)));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed) {
      setBusy(false);
      setError(failed === 1 ? '1 thread could not be restarted. Try again, or open it.' : `${failed} threads could not be restarted. Try again, or open them.`);
      return;
    }
    try { useEndless.getState().setSignedOut((await api.endlessSignedOutDismiss(entry.provider, entry.accountId)).signedOut); }
    catch { setHidden(`${key}@${entry.at}`); }
    finally { setBusy(false); }
  };

  const h = mobile ? 34 : 28;
  const action: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 5, height: h, padding: '0 10px', borderRadius: 'var(--radius-pill)', border: 'none', background: 'var(--color-accent)', color: 'var(--color-on-accent)', font: 'inherit', fontSize: fontVar(13), fontWeight: 600, cursor: 'pointer', flexShrink: 0 };
  const ghost: React.CSSProperties = { ...action, background: 'transparent', color: 'var(--color-text-secondary)', fontWeight: 500, border: '1px solid var(--color-border)' };
  const close: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: h, height: h, padding: 0, border: 'none', borderRadius: 'var(--radius-pill)', background: 'transparent', color: 'var(--color-text-tertiary)', cursor: 'pointer', flexShrink: 0 };
  const signedIn = !entry.signedOut;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, padding: mobile ? '8px 16px 4px' : '8px 20px 4px' }}>
      <div data-testid="chat-signin-pill" role="group" aria-label={signedIn ? 'Signed in' : `${who} is signed out`} title={signedIn ? undefined : entry.reason}
        style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, maxWidth: '100%', padding: '4px 4px 4px 12px', borderRadius: mobile ? 'var(--radius-lg)' : 'var(--radius-pill)', border: '1px solid var(--color-border-strong)', background: 'var(--color-elevated)', color: 'var(--color-text-primary)', fontSize: fontVar(13.5) }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {signedIn
            ? <CheckCircle size={16} weight="fill" color="var(--color-status-green)" style={{ flexShrink: 0 }} />
            : <WarningCircle size={16} weight="fill" color="var(--color-status-yellow)" style={{ flexShrink: 0 }} />}
          <span style={{ fontWeight: 500, overflowWrap: 'anywhere' }}>{signedIn ? 'Signed in' : `${who} is signed out`}</span>
        </span>
        <span aria-hidden style={{ color: 'var(--color-text-tertiary)' }}>·</span>
        {signedIn ? (
          <button type="button" onClick={() => void restart()} disabled={busy} style={{ ...action, opacity: busy ? 0.6 : 1 }}>
            <ArrowClockwise size={14} weight="bold" />{`Restart ${stopped} stopped thread${stopped === 1 ? '' : 's'}`}
          </button>
        ) : (
          <>
            <button type="button" onClick={() => void signIn()} style={action}><SignIn size={14} weight="bold" />Sign in</button>
            {entry.provider === 'claude' && (
              <button type="button" onClick={() => setSwitching(true)} style={ghost}><UserSwitch size={14} weight="bold" />Switch account</button>
            )}
          </>
        )}
        <button type="button" aria-label="Dismiss" title="Dismiss" onClick={dismiss} style={close}><X size={14} weight="bold" /></button>
      </div>
      {landed && <span role="status" style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)', textAlign: 'center' }}>{landed}</span>}
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', textAlign: 'center' }}>{error}</span>}
      {signingIn && flow !== 'cli-thread' && (
        <Modal open sheet={mobile} title={`Sign in to ${who}`} onClose={() => setSigningIn(false)} maxWidth={440}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>{entry.reason}.</span>
            <SignInFlowBody flow={flow} account={target} onDone={done} onCancel={() => setSigningIn(false)} />
          </div>
        </Modal>
      )}
      {switching && <ChatAccountSheet open onClose={() => setSwitching(false)} />}
    </div>
  );
}
