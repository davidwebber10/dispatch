import type { ShareInfo, ShareServerSettings, ThreadShares } from '../api/share';

/** A live share as the daemon answers it (tests only). */
export function shareFixture(over: Partial<ShareInfo> = {}): ShareInfo {
  return {
    id: 'abcdefghjkmn', terminalId: 't1', url: 'https://lookwith.me/abcdefghjkmn', pin: 'K7PM3QX9',
    kind: 'pretty', mode: 'view', tools: [], approval: 'filter', expiresAt: null, createdAt: 0,
    hostOnline: true, viewers: [], pending: [], interactAllowed: true, history: false, maskSecrets: true, viewerTurn: null, ...over,
  };
}

/** The share-server settings (tests only). Configured, the spec defaults. */
export function shareSettingsFixture(over: Partial<ShareServerSettings> = {}): ShareServerSettings {
  return {
    configured: true, url: 'https://lookwith.me',
    defaults: { mode: 'view', minutes: 120, tools: [], approval: 'filter', maskSecrets: true }, ...over,
  };
}

/**
 * Both links of a thread (tests only). `view` and `interact` take overrides; omitted or null is no
 * link in that mode. The Interact link has its own id, URL and PIN.
 */
export function sharesFixture({ view = null, interact = null }: { view?: Partial<ShareInfo> | null; interact?: Partial<ShareInfo> | null } = {}): ThreadShares {
  return {
    view: view ? shareFixture({ mode: 'view', ...view }) : null,
    interact: interact ? shareFixture({ id: 'pqrstvwxyz23', url: 'https://lookwith.me/pqrstvwxyz23', pin: 'R4TW8NHZ', mode: 'interact', expiresAt: Date.now() + 3_600_000, ...interact }) : null,
  };
}
