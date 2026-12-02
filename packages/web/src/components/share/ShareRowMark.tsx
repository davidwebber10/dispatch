import { shareTotals, useLiveShares } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { ShareIndicator } from './ShareIndicator';

/**
 * The share indicator of one thread, from the live-share list: nothing while it is not shared
 * (2026-12-01). The count is the viewers of both links (View only and Interact); amber while a
 * prompt on the Interact link waits.
 */
export function ShareRowMark({ terminalId, size }: { terminalId: string; size?: number }) {
  const allowed = useFeature('share');
  const totals = shareTotals(useLiveShares(allowed ? terminalId : null));
  if (!allowed || !totals) return null;
  return <ShareIndicator viewers={totals.viewers} live={totals.live} waiting={totals.waiting} size={size} />;
}
