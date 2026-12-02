import { useState } from 'react';
import { Broadcast } from '@phosphor-icons/react';
import { useTabs, findTerminal } from '../../stores/tabs';
import { useLiveShare } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { fontVar } from '../../lib/fontSize';
import { HEADER_BOX, HEADER_INNER, HEADER_PAD } from '../layout/headerButton';
import { ShareThreadModal } from './ShareThreadModal';

/**
 * The "Sharing" chip in a thread's header (spec 2026-12-01) while the thread has a live share: the
 * viewer count beside it, and a click opens the Share dialog. Two looks, as the alert bell has: the
 * desktop's floating glassy group over the thread, and the phone header's bare box.
 */
export function ShareChip({ terminalId, floating = false }: { terminalId: string; floating?: boolean }) {
  const allowed = useFeature('share');
  const share = useLiveShare(allowed ? terminalId : null);
  const tab = useTabs((s) => findTerminal(s.byProject, terminalId));
  const [open, setOpen] = useState(false);
  if (!allowed || !share || !tab) return null;
  const n = share.viewers.length;
  const name = `Sharing, ${n} ${n === 1 ? 'viewer' : 'viewers'}${share.pending.length ? `, ${share.pending.length} waiting for you` : ''}`;
  return (
    <>
      <div style={{
        display: 'flex', padding: floating ? 3 : HEADER_PAD,
        ...(floating ? {
          borderRadius: 'var(--radius-lg)', background: 'color-mix(in srgb, var(--color-pane) 55%, transparent)', border: '1px solid color-mix(in srgb, var(--color-text-emphasis) 10%, transparent)',
          backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', boxShadow: '0 6px 18px -8px var(--color-shadow)',
        } : HEADER_BOX),
      }}>
        <button type="button" data-testid="share-chip" aria-label={name} title={name} onClick={() => setOpen(true)}
          style={{
            display: 'flex', alignItems: 'center', gap: 6, height: floating ? 32 : HEADER_INNER, padding: '0 10px', border: 'none', cursor: 'pointer',
            borderRadius: floating ? 'var(--radius-md)' : 'var(--radius-sm)', background: 'color-mix(in srgb, var(--color-accent) 14%, transparent)',
            color: 'var(--color-accent)', font: `600 ${fontVar(12.5)} var(--font-sans)`, whiteSpace: 'nowrap',
          }}>
          <Broadcast size={16} weight="bold" />
          <span>Sharing</span>
          <span data-testid="share-chip-count" style={{ font: `500 ${fontVar(11.5)} var(--font-mono)`, opacity: 0.85 }}>{n}</span>
          {share.pending.length > 0 && <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--color-status-yellow)' }} />}
        </button>
      </div>
      {open && <ShareThreadModal tab={tab} onClose={() => setOpen(false)} />}
    </>
  );
}

/** A small mark on a thread row in the sidebar while that thread has a live share. */
export function ShareRowMark({ terminalId }: { terminalId: string }) {
  const allowed = useFeature('share');
  const share = useLiveShare(allowed ? terminalId : null);
  if (!allowed || !share) return null;
  const n = share.viewers.length;
  return (
    <span data-testid="share-row-mark" role="img" aria-label={`Shared, ${n} ${n === 1 ? 'viewer' : 'viewers'}`} title={`Shared live, ${n} ${n === 1 ? 'viewer' : 'viewers'}`}
      style={{ display: 'inline-flex', alignItems: 'center', color: 'var(--color-accent)', flexShrink: 0 }}>
      <Broadcast size={12} weight="bold" />
    </span>
  );
}
