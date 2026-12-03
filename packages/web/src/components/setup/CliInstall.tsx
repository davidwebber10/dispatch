import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowClockwise, CheckCircle, DownloadSimple, WarningCircle } from '@phosphor-icons/react';
import { api } from '../../api/client';
import type { InstallProgress, ProviderName, ProviderStatus } from '../../api/types';
import { INSTALL_COMMAND, INSTALL_NOTE } from '../../lib/harnesses';
import { fontVar } from '../../lib/fontSize';
import { Spinner } from '../common/Spinner';

/** How often a running install is asked for its step. */
export const installPoll = { ms: 1000 };

type Phase = 'missing' | 'installing' | 'installed' | 'failed';

const lastLines = (text: string) => text.trim().split('\n').slice(-3).join('\n');

const button = (disabled: boolean): React.CSSProperties => ({
  minHeight: 38, width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '0 14px',
  background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)',
  fontWeight: 600, fontSize: fontVar(13.5), cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.7 : 1,
});
const box: React.CSSProperties = { background: 'color-mix(in srgb, var(--color-canvas) 50%, transparent)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', padding: '7px 9px' };
const quiet: React.CSSProperties = { fontSize: fontVar(11.5), lineHeight: 1.5, color: 'var(--color-text-tertiary)', overflowWrap: 'anywhere' };

/**
 * Install one agent CLI on the computer that runs Dispatch, from the app: the missing, installing,
 * installed and failed states. The one install control of the wizard, the New Thread window and
 * Settings. A reload during an install finds it again.
 */
export function CliInstall({ provider, label, onStatus }: {
  provider: ProviderName; label: string;
  /** The status that the daemon read after the install. */
  onStatus: (status: ProviderStatus) => void;
}) {
  const [phase, setPhase] = useState<Phase>('missing');
  const [progress, setProgress] = useState<InstallProgress | null>(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState<string | null>(null);
  const alive = useRef(true);
  const report = useRef(onStatus);
  report.current = onStatus;

  const fail = useCallback((message: string) => { setError(message || 'Install failed.'); setPhase('failed'); }, []);

  const read = useCallback(async () => {
    try { return (await api.installProgress?.(provider)) ?? null; } catch { return null; }
  }, [provider]);

  useEffect(() => {
    alive.current = true;
    setPhase('missing'); setProgress(null); setError('');
    void read().then((p) => {
      if (!alive.current || !p) return;
      if (p.state === 'installing') { setProgress(p); setPhase('installing'); }
      else if (p.state === 'failed') fail(lastLines(p.error ?? ''));
    });
    return () => { alive.current = false; };
  }, [provider, read, fail]);

  useEffect(() => {
    if (phase !== 'installing') return;
    const timer = setInterval(() => {
      void read().then(async (p) => {
        if (!alive.current || !p) return;
        if (p.state === 'installing') setProgress(p);
        else if (p.state === 'failed') fail(lastLines(p.error ?? ''));
        else if (p.state === 'installed') {
          setVersion(p.version); setPhase('installed');
          const status = (await api.recheckProviders(true).catch(() => [])).find((s) => s.name === provider);
          if (status && alive.current) report.current(status);
        }
      });
    }, installPoll.ms);
    return () => clearInterval(timer);
  }, [phase, provider, read, fail]);

  const install = async () => {
    setError(''); setProgress(null); setPhase('installing');
    try {
      const result = await api.installProvider(provider);
      if (result.ok) { setVersion(result.status.version ?? null); setPhase('installed'); }
      else fail(lastLines(result.output));
      report.current(result.status);
    } catch (err) {
      // A phone or a tunnel can drop a long request while the install goes on: ask before saying it failed.
      const p = await read();
      if (p?.state === 'installing') { setProgress(p); return; }
      fail(err instanceof Error ? err.message : 'Install failed.');
    }
  };

  if (phase === 'installed') {
    return (
      <div data-testid="cli-installed" role="status" style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>
        <CheckCircle size={16} weight="fill" color="var(--color-accent)" style={{ flex: 'none' }} />
        <span>{label} is installed{version ? ` (version ${version})` : ''}.</span>
      </div>
    );
  }

  const busy = phase === 'installing';
  const percent = progress?.percent ?? null;
  return (
    <div data-testid={`cli-install-${phase}`} style={{ display: 'flex', flexDirection: 'column', gap: 9, minWidth: 0 }}>
      {/* What Install does, in one box: the command it runs, or a sentence where it runs none. */}
      {INSTALL_NOTE[provider]
        ? <div style={{ ...quiet, ...box }}>{INSTALL_NOTE[provider]}</div>
        : <div style={{ ...quiet, ...box, font: `400 ${fontVar(10.5)} var(--font-mono)`, overflowX: 'auto', whiteSpace: 'nowrap', overflowWrap: 'normal' }}>{INSTALL_COMMAND[provider]}</div>}
      {busy && (
        <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ fontSize: fontVar(12), color: 'var(--color-text-secondary)' }}>
            {progress?.step ?? 'Starting'}{percent !== null ? ` ${percent}%` : ''}
          </div>
          {percent !== null && (
            <div role="progressbar" aria-label="Download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
              style={{ height: 4, borderRadius: 'var(--radius-sm)', background: 'var(--color-hover)', overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${percent}%`, background: 'var(--color-accent)' }} />
            </div>
          )}
        </div>
      )}
      {phase === 'failed' && (
        <div role="alert" style={{ display: 'flex', gap: 8, fontSize: fontVar(11.5), lineHeight: 1.5, color: 'var(--color-status-red)' }}>
          <WarningCircle size={15} weight="fill" style={{ flex: 'none', marginTop: 1 }} />
          <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 0 }}>{error}</span>
        </div>
      )}
      <button type="button" disabled={busy} onClick={() => void install()} style={button(busy)}>
        {busy ? (<><Spinner size={13} color="var(--color-on-accent)" /> Installing {label}…</>)
          : phase === 'failed' ? (<><ArrowClockwise size={15} weight="bold" /> Retry</>)
            : (<><DownloadSimple size={15} weight="bold" /> Install {label}</>)}
      </button>
    </div>
  );
}
