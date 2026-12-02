import type {
  EndReason, PresenceFrame, PromptState, RoomToViewerFrame, ShareConfig, ShareKind, Viewer, Who,
} from './protocol';
import { foldItems, upsertItems } from './items';

// The viewer's state, folded from the room's frames (a pure reducer, so every frame is testable).
// CLI bytes (snapshot data, pty) are not state: the socket hands them to the terminal (cliFeed.ts).

/** One message this viewer sent, from Send to the owner's answer. */
export interface MyPrompt {
  localId: string;
  text: string;
  pid?: string;
  /** `sending`: not acknowledged by the room yet. `failed`: the room refused it (see `error`). */
  state: 'sending' | PromptState | 'failed';
  reason?: string;
  error?: string;
  at: number;
}

export interface PeerState extends PresenceFrame { at: number }

/** Someone's live draft (text typed, not sent yet). */
export interface DraftState { who: Who; text: string; at: number }

export interface ShareState {
  connected: boolean;
  ended: EndReason | null;
  me: Who | null;
  kind: ShareKind | null;
  config: ShareConfig | null;
  hostOnline: boolean;
  busy: boolean;
  title: string;
  items: unknown[];
  cliSize: { cols: number; rows: number } | null;
  viewers: Viewer[];
  peers: Record<string, PeerState>;
  /** The owner's name, learned from their presence frames (the room does not send it otherwise). */
  ownerName: string | null;
  prompts: MyPrompt[];
  /** Other people's live drafts by person id (the owner's and other viewers'). */
  drafts: Record<string, DraftState>;
  /** A room error that is not about a prompt this viewer is sending. */
  notice: string | null;
}

export const initialState: ShareState = {
  connected: false, ended: null, me: null, kind: null, config: null, hostOnline: false, busy: false, title: '',
  items: [], cliSize: null, viewers: [], peers: {}, ownerName: null, prompts: [], drafts: {}, notice: null,
};

export type ShareAction =
  | { type: 'frame'; frame: RoomToViewerFrame; now: number }
  | { type: 'socket'; open: boolean }
  | { type: 'send'; localId: string; text: string; now: number }
  | { type: 'local-error'; localId: string; error: string }
  | { type: 'dismiss'; localId: string }
  | { type: 'ended'; reason: EndReason };

const PROMPT_ERRORS = new Set(['rate-limited', 'view-only', 'too-long', 'host-offline']);

function patchPrompt(list: MyPrompt[], match: (p: MyPrompt) => boolean, patch: Partial<MyPrompt>): MyPrompt[] {
  const i = list.findIndex(match);
  if (i < 0) return list;
  const out = list.slice();
  out[i] = { ...out[i], ...patch };
  return out;
}

export function shareReducer(s: ShareState, a: ShareAction): ShareState {
  switch (a.type) {
    case 'socket': return { ...s, connected: a.open };
    case 'ended': return { ...s, ended: a.reason, connected: false };
    case 'send': return { ...s, prompts: [...s.prompts, { localId: a.localId, text: a.text, state: 'sending', at: a.now }] };
    case 'local-error': return { ...s, prompts: patchPrompt(s.prompts, (p) => p.localId === a.localId, { state: 'failed', error: a.error }) };
    case 'dismiss': return { ...s, prompts: s.prompts.filter((p) => p.localId !== a.localId) };
    case 'frame': return onFrame(s, a.frame, a.now);
  }
}

function onFrame(s: ShareState, f: RoomToViewerFrame, now: number): ShareState {
  switch (f.t) {
    case 'hello':
      return {
        ...s, connected: true, me: { id: f.vid, name: f.name, color: f.color }, kind: f.kind, config: f.config,
        hostOnline: f.hostOnline, title: f.config.title || s.title, notice: null,
      };
    case 'snapshot':
      if (f.kind === 'pretty') return { ...s, kind: 'pretty', title: f.title || s.title, busy: f.busy, items: Array.isArray(f.items) ? f.items : [] };
      return { ...s, kind: 'cli', title: f.title || s.title, busy: f.busy, cliSize: { cols: f.cols, rows: f.rows } };
    case 'items': {
      const incoming = Array.isArray(f.items) ? f.items : [];
      return { ...s, items: upsertItems(s.items, incoming), drafts: draftsAfterMessages(s.drafts, incoming) };
    }
    case 'draft': {
      if (s.me && f.who.id === s.me.id) return s;
      const drafts = { ...s.drafts };
      if (!f.text) delete drafts[f.who.id];
      else drafts[f.who.id] = { who: f.who, text: f.text, at: now };
      return { ...s, drafts };
    }
    case 'busy':
      return { ...s, busy: f.busy };
    case 'pty':
      return s;
    case 'resize':
      return { ...s, cliSize: { cols: f.cols, rows: f.rows } };
    case 'config':
      return { ...s, config: f.config, title: f.config.title || s.title };
    case 'presence': {
      if (s.me && f.who.id === s.me.id) return s;
      const peers = { ...s.peers };
      if (f.cursor === null && f.sel === null) delete peers[f.who.id];
      else peers[f.who.id] = { ...f, at: now };
      return { ...s, peers, ownerName: f.who.id === 'owner' ? f.who.name : s.ownerName };
    }
    case 'viewers': {
      const ids = new Set(f.list.map((v) => v.vid));
      const peers: Record<string, PeerState> = {};
      for (const [id, p] of Object.entries(s.peers)) if (id === 'owner' || ids.has(id)) peers[id] = p;
      const drafts: Record<string, DraftState> = {};
      for (const [id, d] of Object.entries(s.drafts)) if (id === 'owner' || ids.has(id)) drafts[id] = d;
      return { ...s, viewers: f.list, peers, drafts };
    }
    case 'host':
      return { ...s, hostOnline: f.online, ...(f.online ? {} : { busy: false }) };
    case 'prompt-ack': {
      // The room acknowledges sends in order; match the same text first, then the oldest unacknowledged.
      const waiting = (p: MyPrompt) => p.state === 'sending' && !p.pid;
      let prompts = patchPrompt(s.prompts, (p) => waiting(p) && p.text.trim() === f.text, { pid: f.pid, state: 'checking' });
      if (prompts === s.prompts) prompts = patchPrompt(s.prompts, waiting, { pid: f.pid, state: 'checking', text: f.text });
      return { ...s, prompts };
    }
    case 'prompt-state':
      return { ...s, prompts: patchPrompt(s.prompts, (p) => p.pid === f.pid, { state: f.state, reason: f.reason }) };
    case 'error': {
      if (PROMPT_ERRORS.has(f.code)) {
        const prompts = patchPrompt(s.prompts, (p) => p.state === 'sending' && !p.pid, { state: 'failed', error: f.message });
        if (prompts !== s.prompts) return { ...s, prompts };
      }
      return { ...s, notice: f.message };
    }
    case 'ended':
      return { ...s, ended: f.reason, connected: false, busy: false };
  }
}

/**
 * A real message ends its sender's draft: a viewer's message (it names the viewer) clears the drafts
 * of viewers with that name; any other user message clears the owner's draft.
 */
export function draftsAfterMessages(drafts: Record<string, DraftState>, incoming: unknown[]): Record<string, DraftState> {
  if (Object.keys(drafts).length === 0) return drafts;
  let out = drafts;
  for (const g of foldItems(incoming).groups) {
    for (const r of g.rows) {
      if (r.kind !== 'user') continue;
      for (const [id, d] of Object.entries(out)) {
        const hit = r.viewerName ? id !== 'owner' && d.who.name === r.viewerName : id === 'owner';
        if (hit) { if (out === drafts) out = { ...drafts }; delete out[id]; }
      }
    }
  }
  return out;
}

/** Drafts to show: updated in the last 5 s, oldest first (the newest is at the bottom). */
export const DRAFT_TTL_MS = 5000;
export function liveDrafts(drafts: Record<string, DraftState>, now: number): DraftState[] {
  return Object.values(drafts).filter((d) => d.text && now - d.at <= DRAFT_TTL_MS).sort((a, b) => a.at - b.at);
}

/** The words for a prompt state (Checking → Waiting for the owner → Sent / Declined / Blocked). */
export function promptLabel(p: MyPrompt): string {
  switch (p.state) {
    case 'sending': return 'Sending';
    case 'checking': return 'Checking';
    case 'waiting': return 'Waiting for the owner';
    case 'sent': return 'Sent';
    case 'declined': return p.reason ? `Declined: ${p.reason}` : 'Declined';
    case 'blocked': return p.reason ? `Blocked: ${p.reason}` : 'Blocked';
    case 'failed': return p.error ?? 'Not sent';
  }
}

/** "1 h 52 min left", "12 min left", "Less than a minute left"; null for a share with no end. */
export function timeLeft(expiresAt: number | null | undefined, now: number): string | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  const ms = expiresAt - now;
  if (ms <= 60_000) return 'Less than a minute left';
  const min = Math.floor(ms / 60_000);
  const d = Math.floor(min / 1440);
  if (d >= 1) return `${d} d ${Math.floor((min % 1440) / 60)} h left`;
  const h = Math.floor(min / 60);
  return h >= 1 ? `${h} h ${min % 60} min left` : `${min} min left`;
}

export const ENDED_COPY: Record<EndReason, string> = {
  revoked: 'The owner stopped sharing this thread.',
  expired: 'This share has expired.',
  'pin-abuse': 'This share ended after too many wrong PINs.',
};
