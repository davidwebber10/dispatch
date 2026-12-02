import { useLiveShare } from '../../stores/shares';
import { useFeature } from '../../lib/profile';
import { ShareIndicator } from './ShareIndicator';

/** The share indicator of one thread, from the live-share list: nothing while it is not shared (2026-12-01). */
export function ShareRowMark({ terminalId, size }: { terminalId: string; size?: number }) {
  const allowed = useFeature('share');
  const share = useLiveShare(allowed ? terminalId : null);
  if (!allowed || !share) return null;
  return <ShareIndicator viewers={share.viewers.length} live={share.hostOnline} waiting={share.pending.length > 0} size={size} />;
}
