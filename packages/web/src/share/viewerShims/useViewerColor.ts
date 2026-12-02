import { useContext } from 'react';
import { ViewerColors } from '../viewerColors';

// Viewer shim of components/share/useViewerColor.ts (see map.ts): the colour of a person comes from
// the share room (PrettyView's ViewerColors), not from the owner's share store.
export function useViewerColorByName(name: string | undefined): string {
  const colorOf = useContext(ViewerColors);
  return (name ? colorOf(name) : undefined) ?? 'var(--color-accent)';
}
