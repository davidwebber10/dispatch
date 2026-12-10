import { useEffect, useRef, useState } from 'react';
import { ArrowSquareOut, CheckCircle, SignIn } from '@phosphor-icons/react';
import { api } from '../../api/client';
import type { CliSignInSession, ProviderName } from '../../api/types';
import { fontVar, fontVarInput } from '../../lib/fontSize';
import { plainLoginError } from '../endless/ClaudeLogin';
import { Spinner } from '../common/Spinner';

export const signInPoll = { ms: 2000 };

const primary = (disabled: boolean): React.CSSProperties => ({
  minHeight: 38, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '0 14px',
  background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)',
  fontWeight: 600, fontSize: fontVar(13.5), cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.7 : 1,
});
const plain: React.CSSProperties = { minHeight: 34, padding: '0 12px', background: 'transparent', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-secondary)', font: 'inherit', fontSize: fontVar(13), cursor: 'pointer' };

/**
 * Sign a CLI in from the app (core auth/agy-login.ts): start, open Google's page, paste the code.
 * The same shape as the Claude sign-in (endless/ClaudeLogin.tsx). No terminal, and Dispatch never
 * sees a token: the CLI keeps its own login.
 *
 * `accountId` (plan 2026-12-08 Task 14): sign in an added Antigravity account, with its own routes
 * (its HOME), in place of the CLI login. `autoStart`: start at once, with no first button (the add
 * panel, where "Add and sign in" was the click).
 */
export function CliAppSignIn({ provider, label, onDone, accountId, autoStart }: { provider: ProviderName; label: string; onDone: () => void; accountId?: string; autoStart?: boolean }) {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'code' | 'sending' | 'done'>('idle');
  const [session, setSession] = useState<CliSignInSession | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const finished = useRef(onDone);
  finished.current = onDone;

  // The four calls: the account's own sign-in, or the CLI login's.
  const calls = accountId
    ? {
        start: () => api.accountsAgyLogin(accountId),
        status: () => api.accountsAgyLoginStatus(accountId),
        code: (c: string, id?: string) => api.accountsAgyLoginCode(accountId, c, id),
        cancel: () => api.accountsAgyLoginCancel(accountId),
      }
    : {
        start: () => api.cliSignInStart(provider),
        status: () => api.cliSignInStatus(provider),
        code: (c: string, id?: string) => api.cliSignInCode(provider, c, id),
        cancel: () => api.cliSignInCancel(provider),
      };

  const complete = () => { setPhase('done'); finished.current(); };
  const back = (message: string) => { setError(message); setSession(null); setCode(''); setPhase('idle'); };

  const start = async () => {
    setError(''); setPhase('starting');
    try {
      const s = await calls.start();
      if (s.status === 'complete') return complete();
      if (!s.url) return back(s.error ?? `${label} did not give a sign-in link.`);
      setSession(s); setPhase('code');
    } catch (err) { back(plainLoginError(err)); }
  };

  // The attempt can end with no code from this screen (a timeout, a restart).
  useEffect(() => {
    if (phase !== 'code') return;
    const timer = setInterval(() => {
      calls.status().then(({ session: now }) => {
        if (!now || now.id !== session?.id) back('This sign-in ended. Start it again.');
        else if (now.status === 'complete') complete();
        else if (now.status === 'error') back(now.error ?? 'This sign-in ended. Start it again.');
      }).catch(() => { /* a network blip says nothing about the sign-in */ });
    }, signInPoll.ms);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, provider, accountId, session?.id]);

  // Started once on mount when asked (a ref, so a re-render or a strict-mode remount starts no second one).
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current) return;
    autoStarted.current = true;
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart]);

  const submit = async () => {
    if (!code.trim()) return;
    setError(''); setPhase('sending');
    try {
      const s = await calls.code(code.trim(), session?.id);
      if (s.status === 'complete') return complete();
      back(s.error ?? 'The sign-in did not finish. Start it again.');
    } catch (err) { back(plainLoginError(err)); }
  };

  if (phase === 'done') {
    return (
      <div role="status" style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>
        <CheckCircle size={16} weight="fill" color="var(--color-accent)" /> Signed in to {label}.
      </div>
    );
  }

  if (phase === 'idle' || phase === 'starting') {
    return (
      <div data-testid="cli-signin-idle" style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        {error && <div role="alert" style={{ fontSize: fontVar(11.5), lineHeight: 1.5, color: 'var(--color-status-red)', overflowWrap: 'anywhere' }}>{error}</div>}
        <button type="button" onClick={() => void start()} disabled={phase === 'starting'} style={primary(phase === 'starting')}>
          {phase === 'starting' ? (<><Spinner size={13} color="var(--color-on-accent)" /> Getting the link…</>)
            : (<><SignIn size={15} weight="bold" /> Sign in to {label}</>)}
        </button>
      </div>
    );
  }

  const sending = phase === 'sending';
  return (
    <div data-testid="cli-signin-code" style={{ display: 'flex', flexDirection: 'column', gap: 9, minWidth: 0 }}>
      <a href={session?.url ?? undefined} target="_blank" rel="noreferrer" style={{ ...primary(false), textDecoration: 'none' }}>
        <ArrowSquareOut size={15} weight="bold" /> Open Google sign-in
      </a>
      <div style={{ fontSize: fontVar(12), lineHeight: 1.5, color: 'var(--color-text-secondary)' }}>
        Sign in and allow access. Then copy the code that the page shows, or the address of that page, and paste it here.
      </div>
      <input aria-label="Sign-in code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Paste the code"
        autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }}
        style={{ width: '100%', boxSizing: 'border-box', minHeight: 38, padding: '0 12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border-strong)', background: 'var(--color-elevated)', color: 'var(--color-text-primary)', font: 'inherit', fontSize: fontVarInput(16) }} />
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" onClick={() => void submit()} disabled={sending || !code.trim()} style={{ ...primary(sending || !code.trim()), flex: 1 }}>
          {sending ? 'Checking…' : 'Finish sign-in'}
        </button>
        <button type="button" style={plain} disabled={sending}
          onClick={() => { void calls.cancel().catch(() => {}); back(''); }}>Cancel</button>
      </div>
    </div>
  );
}
