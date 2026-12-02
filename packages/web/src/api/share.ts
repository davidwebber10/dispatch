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
/** PATCH /api/terminals/:tid/share. `minutes` sets the end time again from now; null is Forever. */
export type ShareChangeInput = { mode?: ShareMode; tools?: string[]; minutes?: number | null; approval?: ShareApproval };

const json = (data: unknown) => JSON.stringify(data);
const tid = (terminalId: string) => encodeURIComponent(terminalId);

export const shareApi = {
  getShareServerSettings: () => apiRequest<ShareServerSettings>('/api/settings/share-server'),
  putShareServerSettings: (patch: ShareServerSettingsPatch) =>
    apiRequest<ShareServerSettings>('/api/settings/share-server', { method: 'PUT', body: json(patch) }),
  testShareServer: () => apiRequest<ShareServerTest>('/api/settings/share-server/test', { method: 'POST' }),
  /** The live shares only. */
  listShares: () => apiRequest<{ shares: ShareInfo[] }>('/api/shares'),
  getThreadShare: (terminalId: string) => apiRequest<{ share: ShareInfo | null }>(`/api/terminals/${tid(terminalId)}/share`),
  startThreadShare: (terminalId: string, input: ShareStartInput) =>
    apiRequest<{ share: ShareInfo }>(`/api/terminals/${tid(terminalId)}/share`, { method: 'POST', body: json(input) }),
  changeThreadShare: (terminalId: string, input: ShareChangeInput) =>
    apiRequest<{ share: ShareInfo }>(`/api/terminals/${tid(terminalId)}/share`, { method: 'PATCH', body: json(input) }),
  /** Stop the viewer's turn that runs now (the owner's brake). */
  stopViewerTurn: (terminalId: string) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share/stop-turn`, { method: 'POST' }),
  stopThreadShare: (terminalId: string) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share`, { method: 'DELETE' }),
  approveSharePrompt: (shareId: string, pid: string) =>
    apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/approve`, { method: 'POST' }),
  declineSharePrompt: (shareId: string, pid: string) =>
    apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/decline`, { method: 'POST' }),
};
