import { Broadcast } from '@phosphor-icons/react';
import { useLiveShare } from '../../stores/shares';
import { useFeature } from '../../lib/profile';

/** A small mark on a thread row in the sidebar while that thread has a live share (2026-12-01). */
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
