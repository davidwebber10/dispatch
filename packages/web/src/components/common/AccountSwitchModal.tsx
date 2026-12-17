import { useEffect, useState } from 'react';
import { Check } from '@phosphor-icons/react';
import type { Terminal } from '../../api/types';
import { api } from '../../api/client';
import { useTabs } from '../../stores/tabs';
import { useThreadStatus } from '../../stores/threadStatus';
import { useAccounts, accountProviderOf, threadAccount } from '../../stores/accounts';
import { useIsMobile } from '../../hooks/useIsMobile';
import { hostCopy } from '../../lib/hostCopy';
import { Modal } from './Modal';
import { fontVar } from '../../lib/fontSize';
import { useUsageLimits } from '../../stores/usageLimits';
import { useNow } from '../../hooks/useNow';
import { chipRings } from '../layout/usageGauge';
import { ProviderRing } from '../layout/UsageChip';
import { ACCOUNT_PROVIDER_SPECS } from '../../lib/accountProviders';
import { featuresOf, harnessLabel } from '../../lib/harnessFeatures';


/**
 * "Switch account…" for one thread (multi-account, 2026-11-06): the signed-in accounts of its
 * harness, the current one marked. Picking another and confirming pins it on the thread and
 * restarts the thread under that login. Opened from the thread menu (right-click, ⋯, long-press)
 * and from the Details pane, on desktop and on the phone.
 */
export function AccountSwitchModal({ tab, onClose }: { tab: Terminal; onClose: () => void }) {
  const isMobile = useIsMobile();
  const view = useAccounts((s) => s.view);
  useEffect(() => { void useAccounts.getState().load(); }, []);
  const threadStatus = useThreadStatus((s) => s.byTerminal[tab.id]?.threadStatus);
  const midTurn = threadStatus === 'working' || threadStatus === 'starting';
  const provider = accountProviderOf(tab.type);
  const current = threadAccount(view, tab);
  const accounts = (provider && view ? view[provider] : undefined) ?? [];
  const spec = provider ? ACCOUNT_PROVIDER_SPECS[provider] : null;
  // Each account's usage ring, the same as the rail's (owner, 2026-11-13: pick the account by its usage).
  const summary = useUsageLimits((s) => s.summary);
  useEffect(() => { if (!useUsageLimits.getState().summary) void useUsageLimits.getState().load().catch(() => {}); }, []);
  const now = useNow(60_000);
  const rings = chipRings(summary, now).filter((r) => r.provider === tab.type);
  const ringOf = (id: string) => rings.find((r) => r.accountId === id) ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPretty = (tab.config as { transport?: string })?.transport === 'structured';
  // A harness whose Pretty threads share one process (Codex's app-server) has one login there: only cli.
  const oneLogin = featuresOf(tab.type).sharedPrettyProcess && isPretty;
  const blocked = (id: string) => oneLogin && id !== 'cli';
  // A thread with no saved account runs on the default of the moment: that one can be picked too, which saves it.
  const unsaved = !!current && !current.pinned && !oneLogin;
  const target = picked && (unsaved || picked !== current?.id) ? accounts.find((a) => a.id === picked) ?? null : null;

  const confirm = async () => {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.switchAccount(tab.id, target.id, midTurn ? { force: true } : undefined);
      await useTabs.getState().loadTabs(tab.sessionId);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not switch the account.');
      setBusy(false);
    }
  };

  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left', padding: isMobile ? '12px 12px' : '9px 10px', background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', cursor: 'pointer', font: 'inherit' };
  // Never lead with the thread's name: a long one made the note read as one run-on sentence.
  // With no saved account only the daemon knows whether the session is in the picked login (core thread-account.ts).
  const note = target
    ? !featuresOf(tab.type).accountSwitchResumes
      ? unsaved
        ? `This thread restarts under “${target.label}” and keeps its conversation, unless Dispatch finds that conversation on another login. Then it starts a new ${harnessLabel(tab.type)} session. Its Dispatch history stays.`
        : `This thread restarts under “${target.label}” with a fresh ${harnessLabel(tab.type)} session. Its Dispatch history stays.`
      : `This thread restarts under “${target.label}” and resumes its session.`
    : null;

  return (
    <Modal open sheet={isMobile} title="Switch account" onClose={onClose} maxWidth={420}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {!view ? (
          <span style={{ fontSize: fontVar(13), color: 'var(--color-text-tertiary)' }}>{hostCopy('accounts.none', 'The daemon has no accounts yet. Update it to use more than one login.')}</span>
        ) : !provider || !view[provider] ? (
          <span style={{ fontSize: fontVar(13), color: 'var(--color-text-tertiary)' }}>This thread type has no accounts.</span>
        ) : (
          <>
            <span style={{ fontSize: fontVar(13), color: 'var(--color-text-secondary)' }}>
              {unsaved
                ? `This thread has no saved ${spec?.harnessTitle ?? tab.type} account, so a change of the default account can move it. Pick one to keep it there.`
                : `The ${spec?.harnessTitle ?? tab.type} account this thread runs on. Pick another to restart the thread under it.`}
            </span>
            <div role="radiogroup" aria-label="Account" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {accounts.map((a) => {
                const on = (picked ?? (unsaved ? null : current?.id)) === a.id;
                const off = blocked(a.id);
                return (
                  <button key={a.id} type="button" role="radio" aria-checked={on} disabled={off}
                    title={off ? 'A Codex Pretty thread runs on the CLI login only. Switch it to CLI mode first.' : undefined}
                    onClick={() => { if (!off) { setPicked(a.id); setError(null); } }}
                    style={{ ...row, opacity: off ? 0.45 : 1, cursor: off ? 'not-allowed' : 'pointer', borderColor: on ? 'var(--color-accent)' : 'var(--color-border)' }}>
                    <span style={{ width: 16, display: 'inline-flex', justifyContent: 'center', color: 'var(--color-accent)' }}>{on && <Check size={14} weight="bold" />}</span>
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <span style={{ fontSize: fontVar(isMobile ? 15 : 13.5), fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.label}</span>
                      <span style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>
                        {[a.email, a.plan, current?.id === a.id ? (current.pinned ? 'current' : 'current (the default)') : null].filter(Boolean).join(' · ') || ' '}
                      </span>
                    </span>
                    {(() => { const ring = ringOf(a.id); return ring ? <span style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex' }}><ProviderRing ring={ring} size={isMobile ? 30 : 26} /></span> : null; })()}
                  </button>
                );
              })}
            </div>
            {note && (
              <div role="note" style={{ fontSize: fontVar(12.5), lineHeight: 1.5, color: midTurn ? 'var(--color-status-yellow)' : 'var(--color-text-secondary)' }}>
                {midTurn ? 'This thread is working: the switch stops its turn. ' : ''}{note}
              </div>
            )}
            {error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
              <button type="button" onClick={onClose} style={{ height: isMobile ? 40 : 32, padding: '0 14px', background: 'transparent', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', font: 'inherit', fontSize: fontVar(13), cursor: 'pointer' }}>Cancel</button>
              <button type="button" disabled={!target || busy} onClick={() => void confirm()}
                style={{ height: isMobile ? 40 : 32, padding: '0 14px', background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)', font: 'inherit', fontSize: fontVar(13), fontWeight: 600, cursor: !target || busy ? 'default' : 'pointer', opacity: !target || busy ? 0.6 : 1 }}>
                {busy ? 'Switching…' : 'Switch and restart'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
