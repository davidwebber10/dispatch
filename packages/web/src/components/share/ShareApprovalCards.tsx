import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, UserCircle, Warning } from '@phosphor-icons/react';
import { shareApi, shareErrorText, type SharePendingPrompt } from '../../api/share';
import { useLiveShares, useShares } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { revealText } from '../../lib/revealText';
import { Button } from '../ui';

const card: React.CSSProperties = {
  border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)',
  padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8,
};

const note: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-secondary)' };
const marker: React.CSSProperties = {
  font: `500 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-status-red)', background: 'color-mix(in srgb, var(--color-status-red) 12%, transparent)',
  borderRadius: 'var(--radius-xs)', padding: '0 3px', margin: '0 1px', whiteSpace: 'nowrap',
};
const plural = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;

/**
 * The text of one prompt, all of it (security review M5): a scroll box with a "more below" line while
 * text is out of sight, each hidden character as a ⟨U+…⟩ marker, each run of empty lines as one
 * marker, and the count of characters and lines.
 */
function PromptText({ p }: { p: SharePendingPrompt }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const shown = revealText(p.text);
  const measure = () => {
    const el = box.current;
    if (el) setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
  };
  useLayoutEffect(measure, [p.text]);
  return (
    <>
      <div ref={box} onScroll={measure} data-testid="share-approval-text" style={{ padding: '8px 10px', background: 'var(--color-pane)', borderRadius: 'var(--radius-sm)', fontSize: fontVar(13), lineHeight: 1.5, color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 240, overflow: 'auto', overscrollBehavior: 'contain' }} tabIndex={0} aria-label={`Message from ${p.name}`}>
        {shown.parts.map((part, i) => part.kind === 'text' ? part.text
          : part.kind === 'hidden' ? <span key={i} data-testid="share-hidden-char" title="Hidden character" style={marker}>⟨{part.code}⟩</span>
            : <span key={i} data-testid="share-blank-run" style={{ ...marker, color: 'var(--color-text-secondary)', background: 'var(--color-hover)' }}>⟨{plural(part.count, 'empty line')}⟩</span>)}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px' }}>
        <span data-testid="share-approval-count" style={note}>{plural(p.length ?? p.text.length, 'character')} · {plural(shown.lines, 'line')}</span>
        {more && <span data-testid="share-approval-more" style={note}><ArrowDown size={13} /> More below. Scroll to read all of it.</span>}
      </div>
      {shown.hidden > 0 && (
        <span data-testid="share-approval-hidden" style={{ ...note, alignItems: 'flex-start', color: 'var(--color-status-red)' }}>
          <Warning size={14} weight="bold" style={{ flexShrink: 0, marginTop: 1 }} />
          {`${plural(shown.hidden, 'hidden character')} shown as ⟨U+…⟩. The agent reads them.`}
        </span>
      )}
    </>
  );
}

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
      setError(shareErrorText(e));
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
          <PromptText p={p} />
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
