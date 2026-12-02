/**
 * Share a live thread (spec docs/superpowers/specs/2026-12-01-share-thread-design.md, "Contracts
 * between the parts"): the owner's routes on the daemon and their shapes. The types copy the
 * contract word for word; the daemon (packages/core/src/share/) answers with them.
 *
 * Every route is owner only. The owner secret of the share server never comes to the web: the
 * settings answer says only `configured` and the URL.
 */
import { apiRequest } from './client';

export type ShareMode = 'view' | 'interact';
/** What happens to a viewer's message (Interact only): wait for the owner, an AI check first (default), or straight in. */
export type ShareApproval = 'ask' | 'filter' | 'allow';

export type ShareServerSettings = {
  configured: boolean;            // url and secret both set
  url: string | null;             // e.g. "https://lookwith.me"
  defaults: { mode: ShareMode; minutes: number | null; tools: string[]; approval: ShareApproval };
};

export type SharePendingPrompt = { pid: string; vid: string; name: string; text: string; reason: string; at: number };
export type ShareViewer = { vid: string; name: string };

export type ShareInfo = {
  id: string; terminalId: string; url: string; pin: string;
  kind: 'pretty' | 'cli'; mode: ShareMode; tools: string[]; approval: ShareApproval;
  expiresAt: number | null; createdAt: number;
  hostOnline: boolean;            // the daemon's socket to the room is open
  viewers: ShareViewer[];
  pending: SharePendingPrompt[];
  interactAllowed: boolean;       // false for non-Claude harnesses
  history: boolean;               // viewers also see the messages from before the share started
  /** A viewer's prompt is running now (its turn ends at the thread's next idle). Not in the written
   *  contract yet: the web reads it when the daemon sends it, and shows nothing without it. */
  viewerTurn?: { vid: string; name: string } | null;
};

/** PUT /api/settings/share-server. The secret is write-only: it goes in, it never comes back. */
export type ShareServerSettingsPatch = { url?: string; secret?: string; defaults?: Partial<ShareServerSettings['defaults']> };
export type ShareServerTest = { ok: boolean; version?: string; error?: string };
/** POST /api/terminals/:tid/share. `minutes: null` is Forever. */
export type ShareStartInput = { mode: ShareMode; tools: string[]; minutes: number | null; approval: ShareApproval; history: boolean };
/**
 * PATCH /api/terminals/:tid/share/:mode. `minutes` sets the end time again from now; null is Forever
 * (the View only link only). No `mode`: a link keeps the mode it was made with (the daemon answers 400).
 */
export type ShareChangeInput = { tools?: string[]; minutes?: number | null; approval?: ShareApproval };
/**
 * The live links of one thread (owner decision 2026-12-01): at most one per mode, each with its own
 * id, URL, PIN, end time, viewers and approvals. "Otherwise I can't give one person interact access
 * without giving it to everyone."
 */
export type ThreadShares = { view: ShareInfo | null; interact: ShareInfo | null };
export const SHARE_MODES: readonly ShareMode[] = ['view', 'interact'];

const json = (data: unknown) => JSON.stringify(data);

/** A share answer, bare (the two-link contract) or wrapped in `{ share }` (the one-link daemon). */
function oneShare(x: unknown): ShareInfo {
  const o = x as { share?: ShareInfo } & ShareInfo;
  return o && typeof o === 'object' && 'share' in o && o.share ? o.share : o;
}
/** `{ view, interact }`; an older daemon's `{ share }` goes under its own mode. */
export function threadSharesFrom(x: unknown): ThreadShares {
  const o = (x ?? {}) as Partial<ThreadShares> & { share?: ShareInfo | null };
  if ('share' in o && !('view' in o) && !('interact' in o)) {
    const s = o.share ?? null;
    return { view: s?.mode === 'view' ? s : null, interact: s?.mode === 'interact' ? s : null };
  }
  return { view: o.view ?? null, interact: o.interact ?? null };
}
const tid = (terminalId: string) => encodeURIComponent(terminalId);

export const shareApi = {
  getShareServerSettings: () => apiRequest<ShareServerSettings>('/api/settings/share-server'),
  putShareServerSettings: (patch: ShareServerSettingsPatch) =>
    apiRequest<ShareServerSettings>('/api/settings/share-server', { method: 'PUT', body: json(patch) }),
  testShareServer: () => apiRequest<ShareServerTest>('/api/settings/share-server/test', { method: 'POST' }),
  /** The live shares only. */
  listShares: () => apiRequest<{ shares: ShareInfo[] }>('/api/shares'),
  /** Both links of the thread; a mode with no live link is null. */
  getThreadShares: async (terminalId: string): Promise<ThreadShares> =>
    threadSharesFrom(await apiRequest<unknown>(`/api/terminals/${tid(terminalId)}/share`)),
  /** A new link in `input.mode`. The daemon answers 409 `{ error: 'exists' }` while that mode has a live link. */
  startThreadShare: async (terminalId: string, input: ShareStartInput): Promise<ShareInfo> =>
    oneShare(await apiRequest<unknown>(`/api/terminals/${tid(terminalId)}/share`, { method: 'POST', body: json(input) })),
  /** Never sends `mode`, even when a caller slips one in: the link's mode is fixed. */
  changeThreadShare: async (terminalId: string, mode: ShareMode, input: ShareChangeInput): Promise<ShareInfo> => {
    const { tools, minutes, approval } = input;
    const body: ShareChangeInput = {};
    if (tools !== undefined) body.tools = tools;
    if (minutes !== undefined) body.minutes = minutes;
    if (approval !== undefined) body.approval = approval;
    return oneShare(await apiRequest<unknown>(`/api/terminals/${tid(terminalId)}/share/${mode}`, { method: 'PATCH', body: json(body) }));
  },
  /** Stop the viewer's turn that runs now (the owner's brake). */
  stopViewerTurn: (terminalId: string) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share/stop-turn`, { method: 'POST' }),
  /** End one link. The other mode's link stays on. */
  stopThreadShare: (terminalId: string, mode: ShareMode) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share/${mode}`, { method: 'DELETE' }),
  approveSharePrompt: (shareId: string, pid: string) =>
    apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/approve`, { method: 'POST' }),
  declineSharePrompt: (shareId: string, pid: string) =>
    apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/decline`, { method: 'POST' }),
};
