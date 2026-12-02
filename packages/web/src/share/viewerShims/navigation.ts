// Viewer shim of stores/navigation.ts (see map.ts): a link to a thread of the owner goes nowhere.
const VIEWER_NAVIGATION = { navigate: (_to: unknown): void => {} };
type ViewerNavigation = typeof VIEWER_NAVIGATION;

export function useNavigation<T>(select: (s: ViewerNavigation) => T): T {
  return select(VIEWER_NAVIGATION);
}
useNavigation.getState = (): ViewerNavigation => VIEWER_NAVIGATION;
