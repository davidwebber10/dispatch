import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle, Key, WarningCircle, ArrowClockwise } from '@phosphor-icons/react';
import { api } from '../../api/client';
import type { Integration, IntegrationLiveReport } from '../../api/types';
import { Button } from '../ui';
import { Spinner } from '../common/Spinner';
import { fontVar } from '../../lib/fontSize';
import { statusLine } from './IntegrationSignIn';

const body: React.CSSProperties = { fontSize: fontVar(13), lineHeight: 1.45, color: 'var(--color-text-secondary)', margin: 0 };
const quiet: React.CSSProperties = { fontSize: fontVar(12), lineHeight: 1.45, color: 'var(--color-text-tertiary)', margin: 0 };
const panel: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 13px', borderRadius: 'var(--radius-md, 10px)', background: 'var(--color-elevated)', border: '1px solid var(--color-border)' };

/** "3 running threads" / "1 running thread". */
const threads = (n: number) => `${n} running thread${n === 1 ? '' : 's'}`;

/**
 * The add sheet after Add: Dispatch checks the server at once, with no thread involved, and says
 * what it found. A server that needs a sign-in gets its Sign in button here. The running threads
 * part says which threads got the tools now and which get them after a restart, with the restart.
 */
export function IntegrationAddResult({ added, live, onDone, onChanged, isMobile }: {
  added: Integration; live?: IntegrationLiveReport | null; onDone: () => void; onChanged: () => Promise<void>; isMobile: boolean;
}) {
  const [row, setRow] = useState<Integration>(added);
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [restarted, setRestarted] = useState<string[] | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const check = useCallback(async (retry: boolean) => {
    setChecking(true); setErr('');
    try { const r = await api.checkIntegration(added.id, retry); if (alive.current) setRow(r); }
    catch { if (alive.current) setErr('Could not reach Dispatch.'); }
    if (alive.current) setChecking(false);
    void onChanged();
  }, [added.id, onChanged]);
  useEffect(() => { void check(false); }, [check]);

  // While a sign-in or a start runs, follow it.
  const state = row.status?.state;
  useEffect(() => {
    if (state !== 'signing_in' && state !== 'starting') return;
    const t = setInterval(async () => {
      try {
        const r = (await api.listIntegrations()).integrations.find((i) => i.id === added.id);
        if (r && alive.current) setRow(r);
      } catch { /* the next tick tries again */ }
    }, 2000);
    return () => clearInterval(t);
  }, [state, added.id]);

  async function signIn() {
    setBusy(true); setErr('');
    try { const r = await api.signInIntegration(added.id); if (r.status) setRow((x) => ({ ...x, status: r.status ?? x.status })); }
    catch (e) { setErr(e instanceof Error && e.message.includes(' — ') ? e.message.split(' — ').slice(1).join(' — ') : 'Could not start the sign-in.'); }
    setBusy(false);
  }

  const waiting = (live?.needRestart ?? []).filter((t) => !restarted?.includes(t.id));
  const idle = waiting.filter((t) => !t.busy);
  async function restartIdle() {
    setBusy(true);
    const done: string[] = [];
    for (const t of idle) { try { await api.relaunchTerminal(t.id); done.push(t.id); } catch { /* listed below as still waiting */ } }
    setRestarted([...(restarted ?? []), ...done]);
    setBusy(false);
  }

  const line = statusLine(row.status);
  const tall = { height: isMobile ? 40 : 32 };
  let icon: React.ReactNode = <Spinner size={14} />;
  let headline = 'Checking the server…';
  let detail: React.ReactNode = <p style={quiet}>Dispatch asks the server once, by itself. No thread is involved.</p>;
  let action: React.ReactNode = null;
  if (!checking || (state && state !== 'idle')) {
    if (state === 'needs_sign_in') {
      icon = <Key size={18} weight="duotone" color="var(--color-status-red)" />;
      headline = 'Sign in to finish';
      detail = <p style={body}>{row.name} asks for a sign-in. Sign in once here: a browser window opens on the computer that runs Dispatch. Threads never open one.</p>;
      action = <Button variant="primary" size="sm" style={{ width: '100%', ...tall }} disabled={busy} onClick={() => void signIn()}>Sign in</Button>;
    } else if (state === 'signing_in') {
      icon = <Spinner size={14} color="var(--color-status-yellow)" />;
      headline = 'Signing in…';
      detail = <p style={body}>{row.status?.message ?? 'Finish the sign-in in the browser window that opened on this computer.'}</p>;
    } else if (state === 'starting') {
      icon = <Spinner size={14} />;
      headline = 'Connecting…';
      detail = <p style={quiet}>Dispatch starts its shared copy of {row.name} and asks for its tools.</p>;
    } else if (state === 'connected') {
      icon = <CheckCircle size={18} weight="fill" color="var(--color-status-green)" />;
      headline = line?.text ?? 'Connected';
      detail = <p style={body}>{row.name} is ready. New threads get its tools.</p>;
    } else if (state === 'error') {
      icon = <WarningCircle size={18} weight="fill" color="var(--color-status-red)" />;
      headline = "Can't connect";
      detail = <p style={{ ...body, overflowWrap: 'anywhere' }}>{row.status?.message ?? 'The server did not answer.'}</p>;
      action = <Button variant="ghost" size="sm" style={{ width: '100%', ...tall }} disabled={busy || checking} onClick={() => void check(true)}><ArrowClockwise size={14} /> Retry</Button>;
    } else {
      // No status: threads run their own copy of a remote row (DISPATCH_SHARED_INTEGRATIONS=0), so there is nothing to check here.
      icon = <CheckCircle size={18} weight="fill" color="var(--color-text-tertiary)" />;
      headline = 'Added';
      detail = <p style={body}>New threads get its tools.</p>;
    }
  }

  return (
    <div data-testid="integration-add-result" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={panel}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <span style={{ display: 'flex', width: 20, justifyContent: 'center', flexShrink: 0 }}>{icon}</span>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: fontVar(14), fontWeight: 600, color: 'var(--color-text-body)' }} data-testid="integration-add-headline">{headline}</div>
            <div style={{ ...quiet, fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.name}</div>
          </div>
        </div>
        {detail}
        {action}
        {err && <p style={{ ...body, color: 'var(--color-status-red)' }}>{err}</p>}
      </div>

      {live && (live.updated.length > 0 || live.needRestart.length > 0) && (
        <div style={panel} data-testid="integration-add-live">
          {live.updated.length > 0 && <p style={body}>{threads(live.updated.length)} got its tools now, without a restart.</p>}
          {waiting.length > 0 && (
            <>
              <p style={body}>{threads(waiting.length)} get these tools after a restart. Their harness loads tools only when the thread starts.</p>
              <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 2 }}>
                {waiting.slice(0, 6).map((t) => (
                  <li key={t.id} style={quiet}>{t.label || t.type}{t.busy ? ' · working now, restart it when it finishes' : ''}</li>
                ))}
                {waiting.length > 6 && <li style={quiet}>and {waiting.length - 6} more</li>}
              </ul>
              {idle.length > 0 && (
                <Button variant="ghost" size="sm" style={{ width: '100%', ...tall }} disabled={busy} onClick={() => void restartIdle()}>
                  {idle.length === 1 ? `Restart ${idle.length === waiting.length ? 'it' : 'the idle one'}` : `Restart the ${idle.length}${idle.length === waiting.length ? '' : ' idle'} threads`}
                </Button>
              )}
            </>
          )}
          {restarted && restarted.length > 0 && <p style={quiet}>Restarted {restarted.length === 1 ? 'one thread' : `${restarted.length} threads`}. They start with the new tools.</p>}
        </div>
      )}

      <Button variant={state === 'needs_sign_in' ? 'ghost' : 'primary'} size="sm" style={{ width: '100%', ...tall }} onClick={onDone}>
        {state === 'needs_sign_in' ? 'Sign in later' : 'Done'}
      </Button>
    </div>
  );
}
