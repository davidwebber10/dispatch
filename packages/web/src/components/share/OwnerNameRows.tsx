import type { ReactNode } from 'react';
import { useFeature } from '../../lib/profile';
import { useHasLiveShare } from '../../stores/shares';
import { ShareNameRows } from '../../share/ViewerBubble';
import { OWNER_COLOR } from '../../share/protocol';

const OWNER_ROWS = { youColor: OWNER_COLOR };

/**
 * The owner's thread view while the thread has a live share: a name row on every human message ("You" on
 * the owner's own, in the owner's pointer colour), as the viewer page draws them, so the two pages line up
 * (owner 2026-12-02). With no share: nothing changes.
 */
export function OwnerNameRows({ terminalId, children }: { terminalId: string | null | undefined; children: ReactNode }) {
  const allowed = useFeature('share');
  const live = useHasLiveShare(allowed ? terminalId : null);
  return <ShareNameRows.Provider value={live ? OWNER_ROWS : null}>{children}</ShareNameRows.Provider>;
}
