// Viewer shim of stores/settings.ts (see map.ts): the settings the owner's transcript components read,
// fixed to the defaults. No daemon call, no storage.
const VIEWER_SETTINGS = {
  coordinatorName: '',
  toolCallsDefault: 'hidden' as const,
  toolCallsThreads: {} as Record<string, 'hidden' | 'shown'>,
};
type ViewerSettings = typeof VIEWER_SETTINGS;

export function useSettings<T>(select: (s: ViewerSettings) => T): T {
  return select(VIEWER_SETTINGS);
}
useSettings.getState = (): ViewerSettings => VIEWER_SETTINGS;

export const useDispatchName = (): string => 'Control Plane';
