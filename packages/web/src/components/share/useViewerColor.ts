import { liveLinks, useShares } from '../../stores/shares';
import { viewerColor } from '../../lib/shareViewers';

/**
 * The pointer color of a viewer, by name, from the viewer lists of the live shares. A viewer who is
 * not in a list now (they left, or the share ended) gets the accent.
 */
export function useViewerColorByName(name: string | undefined): string {
  return useShares((s) => {
    if (!name) return 'var(--color-accent)';
    for (const share of Object.values(s.live).flatMap(liveLinks)) {
      const v = share.viewers.find((x) => x.name === name);
      if (v) return viewerColor(v);
    }
    return 'var(--color-accent)';
  });
}
