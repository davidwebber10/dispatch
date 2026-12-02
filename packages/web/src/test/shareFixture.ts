import type { ShareInfo, ShareServerSettings } from '../api/share';

/** A live share as the daemon answers it (tests only). */
export function shareFixture(over: Partial<ShareInfo> = {}): ShareInfo {
  return {
    id: 'abcdefghjkmn', terminalId: 't1', url: 'https://lookwith.me/abcdefghjkmn', pin: 'K7PM3QX9',
    kind: 'pretty', mode: 'view', tools: [], approval: 'filter', expiresAt: null, createdAt: 0,
    hostOnline: true, viewers: [], pending: [], interactAllowed: true, history: false, ...over,
  };
}

/** The share-server settings (tests only). Configured, the spec defaults. */
export function shareSettingsFixture(over: Partial<ShareServerSettings> = {}): ShareServerSettings {
  return {
    configured: true, url: 'https://lookwith.me',
    defaults: { mode: 'view', minutes: 120, tools: [], approval: 'filter' }, ...over,
  };
}
