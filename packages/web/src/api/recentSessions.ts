import { api } from './client';
import type { CcRecentSession, CodexRecentSession } from './types';

/**
 * The on-disk sessions a New Thread can resume, for a harness that has them (`features.resume`). Each CLI keeps
 * them its own way, so the daemon has one route per harness; this is the one place that picks the route, so a
 * view never tests a harness name. A new resumable harness adds its route here.
 */
const ROUTES: Record<string, (sessionId: string) => Promise<Array<CcRecentSession | CodexRecentSession>>> = {
  'claude-code': (id) => api.recentCcSessions(id),
  codex: (id) => api.recentCodexSessions(id),
};

export function recentSessions(type: string, sessionId: string): Promise<Array<CcRecentSession | CodexRecentSession>> {
  const route = ROUTES[type];
  return route ? route(sessionId) : Promise.resolve([]);
}
