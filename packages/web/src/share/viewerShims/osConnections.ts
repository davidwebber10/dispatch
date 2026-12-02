// Viewer shim of stores/osConnections.ts (see map.ts): the viewer has no company connections, so a
// tool result never becomes a Connect card (an owner action).
const VIEWER_CONNECTIONS = { state: null as { osPublicUrl: string | null } | null, checking: false, checkAgain: async (): Promise<void> => {} };
type ViewerConnections = typeof VIEWER_CONNECTIONS;

export function useOsConnections<T>(select: (s: ViewerConnections) => T): T {
  return select(VIEWER_CONNECTIONS);
}
useOsConnections.getState = (): ViewerConnections => VIEWER_CONNECTIONS;

export function osLink(_pathOrUrl: string, _osPublicUrl: string | null | undefined): string | null {
  return null;
}

export function notConnectedOf(_text: string | undefined): { system: string; label: string; connect: string | null } | null {
  return null;
}
