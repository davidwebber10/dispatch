import { useState } from 'react';
import { UserCircle } from '@phosphor-icons/react';
import { shareApi, type SharePendingPrompt } from '../../api/share';
import { useLiveShares, useShares } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { Button } from '../ui';

const card: React.CSSProperties = {
  border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)',
  padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8,
};

/**
 * A viewer's prompt that the screen flagged waits for the owner (spec 2026-12-01): one card per
 * prompt, in the thread view (above a Pretty thread's composer, above a CLI thread's terminal), with
 * the viewer's name, the text, the reason and Approve / Decline. The cards come from the `pending`
 * list of the thread's Interact link only (a View only link has no prompts), which `share:changed`
 * keeps live.
 */
export function ShareApprovalCards({ terminalId }: { terminalId: string }) {
  const allowed = useFeature('share');
  const share = useLiveShares(allowed ? terminalId : null).interact;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!allowed || !share || share.pending.length === 0) return null;

  const answer = async (p: SharePendingPrompt, decision: 'approve' | 'decline') => {
    setBusy(p.pid); setError(null);
    try {
      if (decision === 'approve') await shareApi.approveSharePrompt(share.id, p.pid);
      else await shareApi.declineSharePrompt(share.id, p.pid);
      const now = useShares.getState().live[terminalId]?.interact;
      if (now) useShares.getState().put(terminalId, 'interact', { ...now, pending: now.pending.filter((x) => x.pid !== p.pid) });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void useShares.getState().loadThread(terminalId);
    } finally { setBusy(null); }
  };

  return (
    <div data-testid="share-approval-cards" style={{ flexShrink: 0, padding: '10px 14px 0', display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 768, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
      {share.pending.map((p) => (
        <div key={p.pid} role="group" aria-label={`Prompt from ${p.name}`} data-testid="share-approval" style={card}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>
            <UserCircle size={16} /> {p.name} wants to send:
          </div>
          <div data-testid="share-approval-text" style={{ padding: '8px 10px', background: 'var(--color-pane)', borderRadius: 'var(--radius-sm)', fontSize: fontVar(13), lineHeight: 1.5, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 240, overflow: 'auto', overscrollBehavior: 'contain' }} tabIndex={0} aria-label={`Message from ${p.name}`}>
            {p.text}
          </div>
          {p.reason && <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>Reason: {p.reason}</span>}
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void answer(p, 'approve')}>Approve</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void answer(p, 'decline')}>Decline</Button>
          </div>
        </div>
      ))}
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</span>}
    </div>
  );
}
