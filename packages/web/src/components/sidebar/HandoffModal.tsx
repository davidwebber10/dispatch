import { useEffect, useState } from 'react';
import { CircleNotch } from '@phosphor-icons/react';
import type { ProviderStatus, Terminal } from '../../api/types';
import { api } from '../../api/client';
import { HARNESSES } from '../../lib/harnesses';
import { HARNESS_MARK } from '../common/HarnessStrip';
import { Modal } from '../common/Modal';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar } from '../../lib/fontSize';

/** The agent harnesses a thread can be handed to: every agent but its own, in catalog order. */
export function handoffTargets(sourceType: string, providers: ProviderStatus[] | null) {
  return HARNESSES.filter((h) => h.provider !== null && h.type !== sourceType && h.modes.includes('pretty'))
    .filter((h) => providers === null ? false : providers.some((p) => p.name === h.provider && p.installed));
}

/** The server's own words from an ApiError ("POST … failed: 422 — <words>"). */
const reason = (err: unknown) => {
  const m = err instanceof Error ? err.message : '';
  const i = m.indexOf(' — ');
  return i >= 0 ? m.slice(i + 3) : 'The handoff failed';
};

/**
 * "Hand off to" (2026-11-28): pick an installed harness, and Dispatch makes a new thread on it, in the
 * same folder, whose first message is a record of this thread's latest history. The source stays.
 */
export function HandoffModal({ tab, onClose, onDone }: { tab: Terminal; onClose: () => void; onDone: (t: Terminal) => void }) {
  const isMobile = useIsMobile();
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.recheckProviders().then((p) => { if (live) setProviders(p); }).catch(() => { if (live) setLoadError(true); });
    return () => { live = false; };
  }, []);
  const targets = handoffTargets(tab.type, providers);

  async function go(type: string) {
    if (busy) return;
    setBusy(type);
    setError(null);
    try {
      const t = await api.handoffTerminal(tab.id, type);
      onDone(t);
    } catch (err) {
      setError(reason(err));
      setBusy(null);
    }
  }

  const rowStyle: React.CSSProperties = {
    display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left',
    padding: isMobile ? '13px 14px' : '10px 12px', minHeight: isMobile ? 52 : 44,
    background: 'var(--color-elevated)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)',
    color: 'var(--color-text-primary)', fontSize: fontVar(isMobile ? 15 : 14), cursor: 'pointer',
  };
  const muted: React.CSSProperties = { fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' };

  return (
    <Modal open sheet title="Hand off to" maxWidth={420} onClose={onClose}>
      <div data-testid="handoff-picker" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: isMobile ? '0 2px 8px' : 0 }}>
        <p style={{ margin: 0, fontSize: fontVar(13), color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>
          A new thread starts on the harness you pick, in the same folder. It gets a record of this thread's latest messages and tool calls. This thread stays as it is.
        </p>
        {providers === null && !loadError && <div style={muted}>Checking which harnesses are installed…</div>}
        {loadError && <div style={muted}>Could not check which harnesses are installed.</div>}
        {providers !== null && targets.length === 0 && <div style={muted}>No other harness is installed on this machine.</div>}
        <div role="list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {targets.map((h) => {
            const Mark = HARNESS_MARK[h.id];
            return (
              <div role="listitem" key={h.id}>
                <button type="button" disabled={!!busy} onClick={() => void go(h.type)} aria-label={`Hand off to ${h.label}`}
                  style={{ ...rowStyle, ...(busy && busy !== h.type ? { opacity: 0.5, cursor: 'default' } : {}) }}>
                  <span style={{ width: 22, display: 'flex', justifyContent: 'center', flexShrink: 0 }}>{Mark ? <Mark size={20} /> : null}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>{h.label}</span>
                  {busy === h.type && <CircleNotch size={18} aria-label="Starting" style={{ animation: 'dispatchSpin 0.9s linear infinite', flexShrink: 0 }} />}
                </button>
              </div>
            );
          })}
        </div>
        {error && <div role="alert" style={{ fontSize: fontVar(13), color: 'var(--color-status-red)' }}>{error}</div>}
      </div>
    </Modal>
  );
}
