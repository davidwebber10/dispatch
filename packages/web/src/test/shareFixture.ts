import type { ShareInfo, ShareServerSettings } from '../api/share';

/** A live share as the daemon answers it (tests only). */
export function shareFixture(over: Partial<ShareInfo> = {}): ShareInfo {
  return {
    id: 'abcdefghjkmn', terminalId: 't1', url: 'https://lookwith.me/abcdefghjkmn', pin: '123456',
    kind: 'pretty', mode: 'view', tools: [], approval: 'filter', expiresAt: null, createdAt: 0,
    hostOnline: true, viewers: [], pending: [], interactAllowed: true, ...over,
  };
}

/** The share-server settings (tests only). Configured, the spec defaults. */
export function shareSettingsFixture(over: Partial<ShareServerSettings> = {}): ShareServerSettings {
  return {
    configured: true, url: 'https://lookwith.me',
    defaults: { mode: 'view', minutes: 120, tools: ['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch'], approval: 'filter' }, ...over,
  };
}
