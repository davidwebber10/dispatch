import { useEffect, useState } from 'react';
import { liveLinks, useShares } from '../../stores/shares';
import { viewerColor } from '../../lib/shareViewers';
import { viewerColorOf } from '../../share/colors';
import type { ShareFrame } from '../../api/share-socket';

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

/** The colors the room gave each viewer, learned from their presence, draft and activity frames (the viewers list has none). */
export function useViewerColors(subscribe: ((fn: (f: ShareFrame) => void) => () => void) | undefined): Record<string, string> {
  const [colors, setColors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!subscribe) return;
    return subscribe((f) => {
      const who = f.who as { id?: unknown; color?: unknown } | undefined;
      if ((f.t !== 'presence' && f.t !== 'draft' && f.t !== 'activity') || !who || typeof who.id !== 'string' || typeof who.color !== 'string') return;
      const id = who.id, color = viewerColorOf(who.id, who.color);
      setColors((c) => (c[id] === color ? c : { ...c, [id]: color }));
    });
  }, [subscribe]);
  return colors;
}
