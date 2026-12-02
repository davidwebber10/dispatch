/**
 * Share a live thread (spec docs/superpowers/specs/2026-12-01-share-thread-design.md, "Contracts
 * between the parts"): the owner's routes on the daemon and their shapes. The types copy the
 * contract word for word; the daemon (packages/core/src/share/) answers with them.
 *
 * Every route is owner only. The owner secret of the share server never comes to the web: the
 * settings answer says only `configured` and the URL.
 */
import { apiRequest } from './client';
import { apiPath } from '../lib/basePath';

export type ShareMode = 'view' | 'interact';
/** What happens to a viewer's message (Interact only): wait for the owner, an AI check first (default), or straight in. */
export type ShareApproval = 'ask' | 'filter' | 'allow';

export type ShareServerSettings = {
  configured: boolean;            // url and secret both set
  url: string | null;             // e.g. "https://lookwith.me"
  /** `maskSecrets`: the default of the Hide secrets switch; an older daemon does not send it (on). */
  defaults: { mode: ShareMode; minutes: number | null; tools: string[]; approval: ShareApproval; maskSecrets?: boolean };
  /** The free relay (lookwith.me): `hosted` while the owner has no server of their own (then `url` is null and
   *  `configured` is true). An older daemon, or one with the free relay off, sends neither. */
  hosted?: boolean;
  hostedUrl?: string | null;
};

/** `length`: the characters of `text`, from the daemon (security review M5); older daemons do not send it.
 *  `viewerEdited`: the viewer changed the text after sending it. */
/**
 * `rev`: the text's revision (Fable H1). Approve sends it back; the daemon refuses another one with 409 `prompt_changed`.
 * `image`: the viewer's image, when they attached one (the bytes load from `sharePromptImageUrl`).
 */
export type SharePendingPrompt = { pid: string; vid: string; name: string; text: string; reason: string; at: number; length?: number; viewerEdited?: boolean; rev: number; image?: SharePromptImage };
/**
 * A viewer's image (spec 2026-12-01-share-viewer-images-design.md): the size of the ONE canonical copy the daemon
 * made. The bytes are never in this list; the card loads them from `sharePromptImageUrl` with the owner's cookie.
 */
export type SharePromptImage = { mediaType: string; width: number; height: number; bytes: number };
/**
 * A prompt let in that has not gone in yet. `by`: who let it in ('filter' the AI check passed it, 'allow' the link
 * lets every message in: both wait for an idle thread, as a gated viewer turn needs its own turn; 'owner' approved
 * it: it goes in at once like the owner's own message, and waits only while another viewer's gated turn runs);
 * `edited`: the owner changed the text before approving it.
 */
export type ShareQueuedPrompt = {
  pid: string; vid: string; name: string; text: string; at: number; by: 'owner' | 'filter' | 'allow'; edited: boolean;
  /** An approved message waits for: another viewer's gated turn, or a CLI dialog (Fable M1). */
  after?: 'viewer-turn' | 'question';
  /** Only on a message the owner approved: an image never goes in without the owner. */
  image?: SharePromptImage;
};
export type ShareViewer = { vid: string; name: string };

export type ShareInfo = {
  id: string; terminalId: string; url: string; pin: string;
  kind: 'pretty' | 'cli'; mode: ShareMode; tools: string[]; approval: ShareApproval;
  expiresAt: number | null; createdAt: number;
  hostOnline: boolean;            // the daemon's socket to the room is open
  viewers: ShareViewer[];
  pending: SharePendingPrompt[];
  /** Let in, not gone in yet, in the order they will go. An older daemon does not send it. */
  queued?: ShareQueuedPrompt[];
  interactAllowed: boolean;       // false for non-Claude harnesses
  history: boolean;               // viewers also see the messages from before the share started
  /** Hide secrets: the secret values Dispatch knows are masked for the viewers. Dispatch keys and PINs always are.
   *  An older daemon does not send it (it always masked). */
  maskSecrets?: boolean;
  /** Allow images: an Interact viewer may attach one image to a message (Pretty thread, Ask me or AI filter only).
   *  An image always waits for the owner. An older daemon does not send it (off). */
  images?: boolean;
  /** A viewer's turn holds the thread: 'pending' | 'open' (it runs now) | 'closed' (stopped; its tools
   *  are denied until the owner's next turn), or null. Always null on the View only link. */
  viewerTurn: { phase: 'pending' | 'open' | 'closed'; name: string } | null;
  /** The tabs the viewers see next to the transcript ('files', '<plugin>:<tab>'). An older daemon does not send it. */
  tabs?: string[];
};

/**
 * A tab the Share dialog can turn on for a thread (GET /api/terminals/:tid/share/tabs). `count`: the Inbox items of
 * this thread (all of them; the dialog says how history changes what shows). `unavailable`: why the switch cannot go
 * on (Files outside a git work tree, or in the home folder).
 */
export type ShareTabOption = { id: string; label: string; icon: string; hint?: string; count?: number; unavailable?: string };

/** A viewer's turn that still holds the thread (pending or open; a closed one is over). */
export const turnRuns = (s: ShareInfo | null | undefined): boolean => !!s?.viewerTurn && s.viewerTurn.phase !== 'closed';

/** The daemon's share error codes as short plain words (2026-12-01 contract). */
const SHARE_ERRORS: Record<string, string> = {
  exists: 'This link is already live.',
  interact_not_allowed: 'Interact needs a Claude thread.',
  mode_fixed: 'A link keeps its mode. End it and make a new one.',
  bad_mode: 'Unknown link type.',
  no_share: 'This link has ended.',
  share_gone: 'This link has ended on the share server.',
  share_server_busy: 'The share server is busy. Try again in a moment.',
  no_viewer_turn: "No viewer's message is running now.",
  no_such_prompt: 'That message is no longer waiting.',
  bad_text: 'The edited message is empty or too long.',
  bad_images: 'Images need an Interact link on a Pretty thread, with Ask me or AI filter.',
  prompt_changed: 'The message changed. Read it again before you approve.',
  bad_rev: 'Reload the page, then approve again.',
  // The free relay (hosted, 2026-12-01): refusals no retry can fix, with the way out.
  relay_budget: 'The free relay is full today. Use your own: Settings → Sharing → Use my own server.',
  budget: 'The free relay is full today. Use your own: Settings → Sharing → Use my own server.',
  install_quota: 'This Mac has used its part of the free relay for today. Use your own: Settings → Sharing → Use my own server.',
  banned: 'The free relay stopped taking shares from this Mac. Use your own: Settings → Sharing → Use my own server.',
  relay_closed: 'The free relay is not open yet. Use your own: Settings → Sharing → Use my own server.',
  relay_signup_full: 'The free relay takes no new installs today. Try again tomorrow, or use your own: Settings → Sharing → Use my own server.',
};
/** The machine code of a share error: the `error` field of the answer, which the client puts after " — ". */
export function shareErrorCode(e: unknown): string | null {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code;
  const m = /—\s*([a-z_]+)\s*$/.exec(e instanceof Error ? e.message : String(e));
  return m ? m[1] : null;
}
/** A share error for the owner: the plain words for a known code, the message otherwise. */
export function shareErrorText(e: unknown): string {
  const code = shareErrorCode(e);
  if (code && SHARE_ERRORS[code]) return SHARE_ERRORS[code];
  return e instanceof Error ? e.message : String(e);
}

/** PUT /api/settings/share-server. The secret is write-only: it goes in, it never comes back. */
/** `url: null, secret: null`: back to the free relay. */
export type ShareServerSettingsPatch = { url?: string | null; secret?: string | null; defaults?: Partial<ShareServerSettings['defaults']> };
/** `relay`: the free relay's day state (normal, degraded, full, unknown); only on the free relay. */
export type ShareServerTest = { ok: boolean; version?: string; error?: string; relay?: string };
/** POST /api/terminals/:tid/share → `{ share }`. `minutes: null` is Forever (View only only). */
export type ShareStartInput = { mode: ShareMode; tools: string[]; minutes: number | null; approval: ShareApproval; history: boolean; maskSecrets?: boolean; images?: boolean; tabs?: string[] };
/**
 * PATCH /api/terminals/:tid/share/:mode. `minutes` sets the end time again from now; null is Forever
 * (the View only link only). No `mode`: a link keeps the mode it was made with (the daemon answers 400).
 */
export type ShareChangeInput = { tools?: string[]; minutes?: number | null; approval?: ShareApproval; maskSecrets?: boolean; images?: boolean; tabs?: string[]; history?: boolean };
/**
 * The live links of one thread (owner decision 2026-12-01): at most one per mode, each with its own
 * id, URL, PIN, end time, viewers and approvals. "Otherwise I can't give one person interact access
 * without giving it to everyone."
 */
/** `notice`: the free relay ended a link of this thread (budget, quota, ban), in plain words, until the next link of that mode. */
export type ShareRelayNotice = { mode: ShareMode; code: string; message: string; at: number };
export type ThreadShares = { view: ShareInfo | null; interact: ShareInfo | null; notice?: ShareRelayNotice };
export const SHARE_MODES: readonly ShareMode[] = ['view', 'interact'];

const json = (data: unknown) => JSON.stringify(data);

/** A share answer: `{ share }` (the daemon's POST and PATCH); a bare ShareInfo is taken as it is. */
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
  return { view: o.view ?? null, interact: o.interact ?? null, ...(o.notice ? { notice: o.notice } : {}) };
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
    const { tools, minutes, approval, maskSecrets, images, tabs, history } = input;
    const body: ShareChangeInput = {};
    if (history !== undefined) body.history = history;
    if (tabs !== undefined) body.tabs = tabs;
    if (maskSecrets !== undefined) body.maskSecrets = maskSecrets;
    if (images !== undefined) body.images = images;
    if (tools !== undefined) body.tools = tools;
    if (minutes !== undefined) body.minutes = minutes;
    if (approval !== undefined) body.approval = approval;
    return oneShare(await apiRequest<unknown>(`/api/terminals/${tid(terminalId)}/share/${mode}`, { method: 'PATCH', body: json(body) }));
  },
  /** The tabs this thread can show viewers (Inbox with its count, Files with its reason when it cannot). */
  getShareTabs: async (terminalId: string): Promise<ShareTabOption[]> =>
    (await apiRequest<{ tabs: ShareTabOption[] }>(`/api/terminals/${tid(terminalId)}/share/tabs`)).tabs ?? [],
  /** Stop the viewer's turn that runs now (the owner's brake). */
  stopViewerTurn: (terminalId: string) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share/stop-turn`, { method: 'POST' }),
  /** End one link. The other mode's link stays on. */
  stopThreadShare: (terminalId: string, mode: ShareMode) => apiRequest<{ ok: true }>(`/api/terminals/${tid(terminalId)}/share/${mode}`, { method: 'DELETE' }),
  /**
   * `rev`: the revision of the text the owner saw (Fable H1; always sent). `text`: the owner's edit; the daemon cleans
   * it like a viewer's message and answers 400 `bad_text` for an empty one (empty text is fine while the image stays).
   * `dropImage`: the owner removes the viewer's image (`image: false`).
   */
  approveSharePrompt: (shareId: string, pid: string, rev: number, text?: string, opts?: { dropImage?: boolean }) => {
    const body: { rev: number; text?: string; image?: false } = { rev };
    if (text !== undefined) body.text = text;
    if (opts?.dropImage) body.image = false;
    return apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/approve`,
      { method: 'POST', body: json(body) });
  },
  declineSharePrompt: (shareId: string, pid: string) =>
    apiRequest<{ ok: true }>(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/decline`, { method: 'POST' }),
};

/** Approve a waiting viewer message, with the owner's edit of its text when `text` is given. */
export const approvePrompt = (shareId: string, pid: string, rev: number, text?: string, opts?: { dropImage?: boolean }) =>
  opts ? shareApi.approveSharePrompt(shareId, pid, rev, text, opts) : shareApi.approveSharePrompt(shareId, pid, rev, text);

/** The owner-only URL of a waiting viewer image: the canonical bytes, exactly what the thread will get. */
export const sharePromptImageUrl = (shareId: string, pid: string) =>
  apiPath(`/api/shares/${encodeURIComponent(shareId)}/prompts/${encodeURIComponent(pid)}/image`);
